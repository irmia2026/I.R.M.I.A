"""Encode the final annotated grid without changing its coordinate system."""
import io
from PIL import Image, features

MAX_BYTES = 1_500_000


def encode_screen(rgb):
    # Text and flat UI often compress much better without losing any glyph pixels.
    # Skip the more expensive encoder on photographic frames.
    lossless = None
    if features.check("webp"):
        with rgb.resize((128, 128), Image.Resampling.NEAREST) as sample:
            simple = sample.getcolors(1024) is not None
        if simple:
            try:
                with io.BytesIO() as buf:
                    rgb.save(buf, "WEBP", lossless=True, method=1)
                    if buf.tell() <= MAX_BYTES:
                        lossless = buf.getvalue()
            except (OSError, ValueError):
                pass
    for quality in (90, 82, 70, 55):
        with io.BytesIO() as buf:
            rgb.save(buf, "JPEG", quality=quality, subsampling=0 if quality == 90 else 2)
            if lossless is not None and len(lossless) <= buf.tell():
                return lossless
            if buf.tell() <= MAX_BYTES:
                return buf.getvalue()
    raise ValueError("screenshot exceeds the 1,500,000 byte image limit; choose a smaller view")
