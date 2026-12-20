# Slope of a line of text: from its corners, and as its pixels show it. Only the OCR workers have the numpy for the second.

import math
import os
from typing import Dict, Optional, Tuple

# Under this the angle an OCR gives to level text strays as well.
_LEAST_DEG = 3
# An upright label cannot stand in for text that lies on its side or upside down.
_MOST_DEG = 45
_MOST_APART_DEG = 4
_REACH_DEG = 8
_MOST_PIXELS = 4000


def turned_box(corners) -> Tuple[float, float, float, float, float]:
    """Centre x and y, width, height and angle of four corners, clockwise from the top left one of the text."""
    (ax, ay), (bx, by), (cx, cy), (dx, dy) = [(float(x), float(y)) for x, y in corners]
    angle = math.degrees(math.atan2(by - ay + cy - dy, bx - ax + cx - dx))
    width = (math.hypot(bx - ax, by - ay) + math.hypot(cx - dx, cy - dy)) / 2
    height = (math.hypot(dx - ax, dy - ay) + math.hypot(cx - bx, cy - by)) / 2
    return (ax + bx + cx + dx) / 4, (ay + by + cy + dy) / 4, width, height, angle


def upright_rect(cx: float, cy: float, width: float, height: float) -> Dict[str, int]:
    return {"left": int(round(cx - width / 2)), "top": int(round(cy - height / 2)),
            "right": int(round(cx + width / 2)), "bottom": int(round(cy + height / 2))}


def may_be_tilted(text: str, width: float, row_height: float, angle: float) -> bool:
    return _LEAST_DEG <= abs(angle) <= _MOST_DEG and width >= 1.5 * row_height and sum(c.isalnum() for c in text) >= 4


def ends_apart(width: float, angle: float) -> bool:
    """One pixel over a tiny word is already three degrees, so its ends have to stand apart for sure."""
    return width * math.sin(math.radians(abs(angle))) >= 2


def seen_tilt(text: str, box, angle: float, pixels) -> Optional[float]:
    """
    Slope in degrees of a line the OCR calls tilted, None when its pixels do not show one.
    box: x, y, width, height, turned clockwise by `angle` around its top-left corner.
    """
    width, height = box[2], box[3]
    if not may_be_tilted(text, width, height, angle):
        return None
    seen, gain = _sharpest_turn(pixels, box, angle)
    if seen * angle <= 0 or abs(seen) < 2 or gain < 1.2 or abs(seen - angle) > _MOST_APART_DEG:
        return None
    return seen if ends_apart(width, seen) else None


def _sharpest_turn(pixels, box, angle):
    """The turn at which the rows of ink stand out most, and how much more than with no turn."""
    # One small crop at a time: a pool of BLAS threads would only take memory.
    os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")
    import numpy as np
    x, y, w, h = box
    turn = math.radians(angle)
    cx = x + (w * math.cos(turn) - h * math.sin(turn)) / 2
    cy = y + (w * math.sin(turn) + h * math.cos(turn)) / 2
    half_w, half_h = w / 2 + h / 4, h * .85
    low, high = min(0., angle) - _REACH_DEG, max(0., angle) + _REACH_DEG
    steepest = math.sin(math.radians(max(abs(low), abs(high))))
    reach_x, reach_y = half_w + half_h * steepest, half_h + half_w * steepest
    x0, x1 = max(0, int(cx - reach_x)), min(pixels.shape[1], int(cx + reach_x) + 1)
    y0, y1 = max(0, int(cy - reach_y)), min(pixels.shape[0], int(cy + reach_y) + 1)
    if x1 - x0 < 4 or y1 - y0 < 4:
        return 0., 1.

    grey = pixels[y0:y1, x0:x1, :3].astype(np.float32) @ np.array([.299, .587, .114], np.float32)
    step = max(1, math.ceil(math.sqrt(grey.size / _MOST_PIXELS)))
    if step > 1:
        rows, columns = grey.shape[0] // step, grey.shape[1] // step
        grey = grey[:rows * step, :columns * step].reshape(rows, step, columns, step).mean(axis=(1, 3))
    dx = (np.arange(grey.shape[1]) + .5) * step + x0 - cx
    dy = ((np.arange(grey.shape[0]) + .5) * step + y0 - cy)[:, None]
    bins = int(2 * half_h / step) + 2

    def sharpness(deg):
        c, s = math.cos(math.radians(deg)), math.sin(math.radians(deg))
        along, across = dx * c + dy * s, (dy * c - dx * s + half_h) / step
        inside = (np.abs(along) <= half_w) & (across >= 0) & (across < bins - 1)
        at, shades = across[inside], grey[inside]
        if shades.size < 16:
            return 0.
        ink = np.abs(shades - np.median(shades))
        row = at.astype(np.int64)
        part = at - row
        total = np.bincount(row, ink * (1 - part), bins) + np.bincount(row + 1, ink * part, bins)
        count = np.bincount(row, 1 - part, bins) + np.bincount(row + 1, part, bins)
        full = count > count.max() * .3
        means = total[full] / count[full]
        return float(((means[1:] - means[:-1]) ** 2).sum() / (means.sum() ** 2 + 1e-6))

    best = float(max(np.arange(low, high + .1, 1.5), key=sharpness))
    near = {deg: sharpness(deg) for deg in (best + k * .25 for k in range(-6, 7))}
    best = max(near, key=near.get)
    return best, near[best] / max(sharpness(0.), 1e-9)
