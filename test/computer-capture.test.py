"""Native capture buffer/handle contracts, without reading the real desktop."""
import ctypes
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src/computer/python'))
from deskhand.engine.capture import grab_region


class CaptureApi:
    def __init__(self, fail=''):
        self.calls, self.fail, self.buffer = [], fail, None
        self.user = SimpleNamespace(GetSystemMetrics=lambda i: {76: -100, 77: 0, 78: 400, 79: 300}[i],
                                    GetDC=lambda hwnd: 1,
                                    ReleaseDC=lambda *args: self.calls.append(('release', *args)))
        self.gdi = SimpleNamespace(CreateCompatibleDC=lambda h: 0 if fail == 'dc' else 2,
                                   DeleteDC=lambda h: self.calls.append(('delete_dc', h)),
                                   CreateDIBSection=self.bitmap, SelectObject=self.select,
                                   DeleteObject=self.delete, BitBlt=self.blit)
    def bitmap(self, source, info, kind, pointer, section, offset):
        if self.fail == 'bitmap': return 0
        self.width, self.height = info._obj.header.width, -info._obj.header.height
        self.buffer = ctypes.create_string_buffer(self.width * self.height * 4)
        pointer._obj.value = ctypes.addressof(self.buffer)
        return 3
    def select(self, dc, obj):
        self.calls.append(('select', dc, obj))
        return 0 if self.fail == 'select' else 4
    def delete(self, obj):
        self.calls.append(('delete_bitmap', obj))
        return True
    def blit(self, target, dx, dy, width, height, source, x, y, flags):
        self.calls.append(('blit', dx, dy, width, height, x, y))
        if self.fail == 'blit': return 0
        for row in range(dy, dy + height):
            for column in range(dx, dx + width):
                offset = (row * self.width + column) * 4
                self.buffer[offset:offset + 4] = bytes([30, 20, 10, 0])
        return 1


class CaptureContracts(unittest.TestCase):
    def test_negative_origin_region_has_correct_colour_padding_and_no_borrowed_buffer(self):
        api = CaptureApi()
        image = grab_region((-110, 10, -80, 30), api=api)
        self.assertEqual(image.size, (30, 20))
        self.assertEqual(image.getpixel((0, 0)), (0, 0, 0))
        self.assertEqual(image.getpixel((10, 0)), (10, 20, 30))
        self.assertIn(('blit', 10, 0, 20, 20, -100, 10), api.calls)
        ctypes.memset(api.buffer, 0, len(api.buffer))
        self.assertEqual(image.getpixel((10, 0)), (10, 20, 30), 'Pillow owns its data after native release')
        image.close()
        self.assertIn(('delete_bitmap', 3), api.calls)
        self.assertIn(('delete_dc', 2), api.calls)
        self.assertIn(('release', None, 1), api.calls)

    def test_each_failure_unwinds_every_acquired_handle(self):
        for failure in ('dc', 'bitmap', 'select', 'blit'):
            api = CaptureApi(failure)
            with self.assertRaises(OSError): grab_region((-50, 10, -30, 30), api=api)
            self.assertIn(('release', None, 1), api.calls)
            if failure != 'dc': self.assertIn(('delete_dc', 2), api.calls)
            if failure in ('select', 'blit'): self.assertIn(('delete_bitmap', 3), api.calls)

    def test_oversized_and_empty_rectangles_allocate_no_native_resources(self):
        for box in ((0, 0, 0, 1), (0, 0, 100_000, 100_000)):
            api = CaptureApi()
            with self.assertRaises(ValueError): grab_region(box, api=api)
            self.assertEqual(api.calls, [])


if __name__ == '__main__': unittest.main()
