"""Visual judgments return to IRMIA's main model; this engine makes no model requests."""

VL_IMAGE_LONG_EDGE = 768


def vl_available():
    return False


def get_chain():
    return []


def reset_chain():
    pass


def setup(config, context=None):
    pass


async def ask(*args, **kwargs):
    return None
