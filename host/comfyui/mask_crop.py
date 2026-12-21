"""The part of an image that a masked edit works on.

A masked edit at about a megapixel for the whole image gives a large photo a
patch that was made small and stretched: soft skin in a sharp face. This cuts
out the masked part with some of its surroundings, so the edit has its pixels
for that part alone. The patch then goes back at `x`, `y`.
"""
import math

import comfy.utils
import torch

GRID = 32


def _span(low, high, size, least):
    """`low` to `high` with half its length again on each side, at least `least` long, inside 0 to `size`."""
    length = min(size, max(least, math.ceil((high - low) * 2)))
    # On the model's grid where the image has room, so a crop used at its own size isn't resampled.
    length = min(size, math.ceil(length / GRID) * GRID)
    if size - length < GRID:
        length = size
    start = min(max(0, (low + high - length) // 2), size - length)
    return start, start + length


class MaskCrop:
    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {
            "image": ("IMAGE",),
            "mask": ("MASK",),
            "megapixels": ("FLOAT", {"default": 1.5, "min": 0.25, "max": 16.0, "step": 0.01}),
        }}

    RETURN_TYPES = ("IMAGE", "MASK", "IMAGE", "INT", "INT")
    RETURN_NAMES = ("crop", "mask", "fit", "x", "y")
    FUNCTION = "crop"
    CATEGORY = "image"

    def crop(self, image, mask, megapixels):
        height, width = image.shape[1:3]
        mask = mask.float().reshape(-1, *mask.shape[-2:])[:1]
        if tuple(mask.shape[1:]) != (height, width):
            mask = torch.nn.functional.interpolate(mask[None], size=(height, width), mode="nearest-exact")[0]
        rows, columns = torch.nonzero(mask[0].amax(1) > 0), torch.nonzero(mask[0].amax(0) > 0)
        if not len(rows):
            raise ValueError("The mask marks nothing to change.")
        # A small mask still gets a megapixel of the image around it, so the model sees what it belongs to.
        top, bottom = _span(int(rows[0]), int(rows[-1]) + 1, height, 1024)
        left, right = _span(int(columns[0]), int(columns[-1]) + 1, width, 1024)
        part = image[:, top:bottom, left:right]
        h, w = part.shape[1:3]
        # Its own size, from one megapixel up to the most.
        area = min(max(h * w, 1024 * 1024), megapixels * 1024 * 1024)
        scale = math.sqrt(area / (h * w))
        fit_w, fit_h = (max(GRID, round(n * scale / GRID) * GRID) for n in (w, h))
        fit = part
        if (fit_w, fit_h) != (w, h):
            fit = comfy.utils.common_upscale(part.movedim(-1, 1), fit_w, fit_h, "lanczos", "disabled").movedim(1, -1)
        return (part, mask[:, top:bottom, left:right], fit, left, top)


NODE_CLASS_MAPPINGS = {"LyricaMaskCrop": MaskCrop}
NODE_DISPLAY_NAME_MAPPINGS = {"LyricaMaskCrop": "Mask Crop"}
