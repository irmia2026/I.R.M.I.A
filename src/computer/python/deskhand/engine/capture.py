"""Capture a physical Windows screen rectangle without copying the whole desktop.

Pillow's Windows bbox path captures the virtual screen before cropping it. Keep
this GDI path scoped to the requested rectangle, and own every native handle for
one call so idle workers retain no bitmap, DC or unbounded reusable buffer.
"""
from __future__ import annotations

import ctypes
from ctypes import wintypes


class _Header(ctypes.Structure):
    _fields_ = [('size', wintypes.DWORD), ('width', wintypes.LONG),
                ('height', wintypes.LONG), ('planes', wintypes.WORD),
                ('bits', wintypes.WORD), ('compression', wintypes.DWORD),
                ('image_bytes', wintypes.DWORD), ('xppm', wintypes.LONG),
                ('yppm', wintypes.LONG), ('colours', wintypes.DWORD),
                ('important', wintypes.DWORD)]


class _Info(ctypes.Structure):
    _fields_ = [('header', _Header), ('colour', wintypes.DWORD)]


class _Api:
    def __init__(self):
        self.user = ctypes.WinDLL('user32', use_last_error=True)
        self.gdi = ctypes.WinDLL('gdi32', use_last_error=True)
        self.user.GetDC.argtypes = [wintypes.HWND]
        self.user.GetDC.restype = wintypes.HDC
        self.user.ReleaseDC.argtypes = [wintypes.HWND, wintypes.HDC]
        self.user.ReleaseDC.restype = ctypes.c_int
        self.user.GetSystemMetrics.argtypes = [ctypes.c_int]
        self.user.GetSystemMetrics.restype = ctypes.c_int
        self.gdi.CreateCompatibleDC.argtypes = [wintypes.HDC]
        self.gdi.CreateCompatibleDC.restype = wintypes.HDC
        self.gdi.DeleteDC.argtypes = [wintypes.HDC]
        self.gdi.DeleteDC.restype = wintypes.BOOL
        self.gdi.CreateDIBSection.argtypes = [wintypes.HDC, ctypes.POINTER(_Info),
                                            wintypes.UINT, ctypes.POINTER(ctypes.c_void_p),
                                            wintypes.HANDLE, wintypes.DWORD]
        self.gdi.CreateDIBSection.restype = wintypes.HBITMAP
        self.gdi.SelectObject.argtypes = [wintypes.HDC, wintypes.HANDLE]
        self.gdi.SelectObject.restype = wintypes.HANDLE
        self.gdi.DeleteObject.argtypes = [wintypes.HANDLE]
        self.gdi.DeleteObject.restype = wintypes.BOOL
        self.gdi.BitBlt.argtypes = [wintypes.HDC, ctypes.c_int, ctypes.c_int, ctypes.c_int,
                                  ctypes.c_int, wintypes.HDC, ctypes.c_int, ctypes.c_int,
                                  wintypes.DWORD]
        self.gdi.BitBlt.restype = wintypes.BOOL


_api = None


def grab_region(bbox=None, *, api=None):
    from PIL import Image
    global _api
    if api is None:
        if _api is None:
            _api = _Api()
        api = _api
    user, gdi = api.user, api.gdi
    sx, sy = user.GetSystemMetrics(76), user.GetSystemMetrics(77)
    sw, sh = user.GetSystemMetrics(78), user.GetSystemMetrics(79)
    if sw <= 0 or sh <= 0:
        raise OSError('Screen geometry unavailable')
    left, top, right, bottom = tuple(int(v) for v in bbox) if bbox is not None else (sx, sy, sx + sw, sy + sh)
    width, height = right - left, bottom - top
    if width <= 0 or height <= 0 or width * height > 64 * 1024 * 1024:
        raise ValueError('Invalid or oversized screenshot rectangle')
    source = target = bitmap = previous = None
    try:
        source = user.GetDC(None)
        if not source: raise OSError('Screen DC unavailable')
        target = gdi.CreateCompatibleDC(source)
        if not target: raise OSError('Capture DC unavailable')
        info = _Info()
        info.header.size = ctypes.sizeof(_Header)
        info.header.width, info.header.height = width, -height
        info.header.planes, info.header.bits = 1, 32
        bits = ctypes.c_void_p()
        bitmap = gdi.CreateDIBSection(source, ctypes.byref(info), 0, ctypes.byref(bits), None, 0)
        if not bitmap or not bits.value: raise OSError('Capture bitmap unavailable')
        previous = gdi.SelectObject(target, bitmap)
        if not previous or previous == ctypes.c_void_p(-1).value:
            previous = None
            raise OSError('Cannot select capture bitmap')
        length = width * height * 4
        # Match Pillow's black padding for rectangles crossing a screen edge.
        ctypes.memset(bits, 0, length)
        clip = (max(left, sx), max(top, sy), min(right, sx + sw), min(bottom, sy + sh))
        if clip[2] > clip[0] and clip[3] > clip[1]:
            if not gdi.BitBlt(target, clip[0] - left, clip[1] - top,
                              clip[2] - clip[0], clip[3] - clip[1], source,
                              clip[0], clip[1], 0x00CC0020):  # SRCCOPY, matching the legacy capture.
                raise OSError('Screen copy failed')
        # Copy out before deleting native storage; no Pillow image aliases freed memory.
        return Image.frombytes('RGB', (width, height), ctypes.string_at(bits, length),
                               'raw', 'BGRX', width * 4, 1)
    finally:
        if target and previous:
            gdi.SelectObject(target, previous)
        deleted = gdi.DeleteObject(bitmap) if bitmap else True
        if target: gdi.DeleteDC(target)
        if bitmap and not deleted: gdi.DeleteObject(bitmap)
        if source: user.ReleaseDC(None, source)
