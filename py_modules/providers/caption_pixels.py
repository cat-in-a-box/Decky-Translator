# Measures what the game draws beside a line of text: key caps, icons, counts, and the free pixels up to them.
# Runs in the OCR worker, the main plugin process has no numpy.

import math
import os

# One small frame at a time: a pool of BLAS threads would only take memory.
os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")

import numpy as np

_LUMA = np.array([.299, .587, .114])


class Frame:
    """An RGBA frame that hands out RGB crops wide enough to subtract from."""

    def __init__(self, rgba, width, height):
        self.width, self.height = width, height
        self._pixels = np.frombuffer(rgba, np.uint8, width * height * 4).reshape(height, width, 4)

    def crop(self, x0, y0, x1, y1):
        return self._pixels[y0:y1, x0:x1, :3].astype(np.int16)


# Three channels one by one, numpy is slow at taking the largest along so short an axis.
def _distance(pixels, colour):
    off = np.abs(pixels - np.asarray(colour, np.int16))
    return np.maximum(np.maximum(off[..., 0], off[..., 1]), off[..., 2])


def _median(pixels):
    pixels = pixels.reshape(-1, 3)
    half = len(pixels) // 2
    low = half if len(pixels) % 2 else half - 1
    middle = np.partition(pixels, (low, half), axis=0)
    return ((middle[low] + middle[half]) / 2).astype(np.int16)


def _upper_fifth(values):
    """np.percentile(values, 80) without its overhead, which counts at a few hundred calls a frame."""
    at = .8 * (len(values) - 1)
    low = int(at)
    high = min(low + 1, len(values) - 1)
    parted = np.partition(values, (low, high))
    return float(parted[low]) + (float(parted[high]) - float(parted[low])) * (at - low)


def _luma(colour):
    return float(np.asarray(colour, float) @ _LUMA)


def _ink_colour(pixels, ground, share):
    """Colour of the pixels furthest from the ground, and how far they are."""
    far = _distance(pixels, ground).ravel()
    count = max(3, int(len(far) * share))
    top = np.argpartition(far, -count)[-count:]
    return pixels.reshape(-1, 3)[top].mean(axis=0), float(np.median(far[top]))


def _connected(ink, seed):
    """The ink that hangs together with the seed, and a crack one pixel wide does not part it."""
    rows, columns = ink.shape
    found = seed.copy()
    count = np.count_nonzero(found)
    x0, y0, x1, y1 = _bounds(found)
    while True:
        # Ink reaches two pixels further at each step, so only that much around it is looked at.
        x0, y0, x1, y1 = max(0, x0 - 2), max(0, y0 - 2), min(columns, x1 + 2), min(rows, y1 + 2)
        part = found[y0:y1, x0:x1]
        tall = part.copy()
        tall[1:] |= part[:-1]
        tall[:-1] |= part[1:]
        tall[2:] |= part[:-2]
        tall[:-2] |= part[2:]
        grown = tall.copy()
        grown[:, 1:] |= tall[:, :-1]
        grown[:, :-1] |= tall[:, 1:]
        grown[:, 2:] |= tall[:, :-2]
        grown[:, :-2] |= tall[:, 2:]
        grown &= ink[y0:y1, x0:x1]
        part[...] = grown
        before, count = count, np.count_nonzero(grown)
        if count == before:
            return found


def _bounds(mask):
    ys, xs = np.flatnonzero(mask.any(axis=1)), np.flatnonzero(mask.any(axis=0))
    return int(xs[0]), int(ys[0]), int(xs[-1]) + 1, int(ys[-1]) + 1


_TO_CONES = np.array([[.4122214708, .5363325363, .0514459929], [.2119034982, .6806995451, .1073969566], [.0883024619, .2817188376, .6299787005]]).T
_TO_LAB = np.array([[.2104542553, .793617785, -.0040720468], [1.9779984951, -2.428592205, .4505937099], [.0259040371, .7827717662, -.808675766]]).T


def _oklab(colours):
    """Lightness and two axes of hue, 0 to 100, even to the eye."""
    v = np.asarray(colours, float) / 255
    return 100 * (np.cbrt(np.where(v <= .04045, v / 12.92, ((v + .055) / 1.055) ** 2.4) @ _TO_CONES) @ _TO_LAB)


def ink_distance(a, b):
    """Blur makes thin letters paler, so a difference in lightness counts less than one in hue."""
    off = (_oklab(a) - _oklab(b)) * (.6, 1.6, 1.6)
    return float(np.sqrt(off @ off))


# From here on a pixel is text or scenery, not a shade of the ground.
_FAR = 60
_FAINT = 35
# The columns of a word where its strokes are least blurred.
_CLEAR_SHARE = .4
_MIXED = 7


def word_inks(frame, boxes):
    """Per word its colour and how far it stands off the ground of the line, None where that cannot be told."""
    x0, y0 = max(0, int(min(b[0] for b in boxes)) - 2), max(0, int(min(b[1] for b in boxes)) - 2)
    x1, y1 = min(frame.width, int(max(b[2] for b in boxes)) + 3), min(frame.height, int(max(b[3] for b in boxes)) + 3)
    if x1 - x0 < 4 or y1 - y0 < 5:
        return [None] * len(boxes)
    pixels = frame.crop(x0, y0, x1, y1)
    off = (pixels - _median(pixels)).astype(np.float32)
    far = np.sqrt((off * off).sum(axis=-1))
    lighter = off @ _LUMA.astype(np.float32) >= 0

    # Scenery goes on around the words, letters stay inside.
    edge = np.ones(far.shape, bool)
    edge[2:-2, 2:-2] = False
    scores = []
    for side in (lighter, ~lighter):
        strong = (far > _FAR) & side
        share = np.count_nonzero(strong) / far.size
        if share < .01:
            scores.append(0.)
            continue
        count = max(3, int(far.size * .06))
        top = np.partition(np.where(side, far, 0).ravel(), -count)[-count:].mean()
        scores.append(top * math.sqrt(share) * max(.02, share - .6 * strong[edge].mean()) / (share + .02))
    if max(scores) <= 0:
        return [None] * len(boxes)
    text = np.where(lighter if 1.2 * scores[0] >= scores[1] else ~lighter, far, 0)

    inks = []
    for box in boxes:
        left, right = max(0, round(box[0]) - x0), min(x1 - x0, round(box[2]) - x0)
        top, bottom = max(0, round(box[1]) - y0), min(y1 - y0, round(box[3]) - y0)
        if right - left < 2 or bottom - top < 3:
            inks.append(None)
            continue
        part = text[top:bottom, left:right]
        rows, columns = part.argmax(axis=0), np.arange(right - left)
        strength = part[rows, columns]
        count = max(2, int(_CLEAR_SHARE * len(columns)))
        clear = np.argpartition(strength, -count)[-count:]
        if strength.max() < _FAINT:
            inks.append(None)
            continue
        colours = pixels[top:bottom, left:right][rows[clear], clear]
        colour = np.median(colours, axis=0)
        mixed = np.median(np.abs(_oklab(colours)[:, 1:] - _oklab(colour)[1:]).sum(axis=1))
        inks.append(None if mixed > _MIXED else (colour, float(np.median(strength[clear]))))
    return inks


class Caption:
    """Words of one line with their own ground and ink. Everything beside them is measured against those."""

    def __init__(self, frame, box):
        x0, y0, x1, y1 = (int(round(v)) for v in box)
        self.frame = frame
        self.x0, self.y0 = max(0, x0), max(0, y0)
        self.x1 = min(frame.width, max(self.x0 + 2, x1))
        self.y1 = min(frame.height, max(self.y0 + 4, y1))
        self.height = self.y1 - self.y0

        pixels = frame.crop(self.x0, self.y0, self.x1, self.y1)
        self.ground = _median(pixels)
        self.ink, self.contrast = _ink_colour(pixels, self.ground, .08)
        far = _distance(pixels, self.ground)
        quiet = far[far < .35 * self.contrast]
        self.noise = _upper_fifth(quiet) if quiet.size else 0.
        finest = max(13., min(.22 * self.contrast, 60.), min(2. * self.noise, .4 * self.contrast))
        self._levels = [finest] + [v * self.contrast for v in (.32, .45, .6) if v * self.contrast > finest + 3]

        rows = (far > .45 * self.contrast).sum(axis=1).astype(float)
        most = max(1., rows.max())
        lettered = np.flatnonzero(rows > .06 * most)
        self._top, self._bottom = (self.y0 + int(lettered[0]), self.y0 + int(lettered[-1]) + 1) if lettered.size else (self.y0, self.y1)
        # Most letters end on the line they stand on.
        full = np.flatnonzero(rows > .4 * most)
        self._baseline = self.y0 + int(full[-1]) + 1 if full.size else self._bottom
        self._beside = {}
        self._strips = {}

    @property
    def _cap(self):
        return max(1, self._bottom - self._top)

    def _ink_beside(self, side, reach, level):
        """Ink map of the strip on one side, columns counted away from the text, and the row the line starts at."""
        up = int(.9 * self.height)
        top, bottom = max(0, self.y0 - up), min(self.frame.height, self.y1 + up)
        if self._strips.get(side, (0,))[0] < reach:
            if side < 0:
                pixels = self.frame.crop(max(0, self.x0 - reach), top, self.x0, bottom)[:, ::-1]
            else:
                pixels = self.frame.crop(self.x1, top, min(self.frame.width, self.x1 + reach), bottom)
            self._strips[side] = reach, _distance(pixels, self.ground)
        return self._strips[side][1][:, :reach] > level, self.y0 - top

    def thing_beside(self, side):
        """Free columns up to the nearest thing on that side and the box of that thing, None where there is nothing."""
        if side not in self._beside:
            for n, level in enumerate(self._levels):
                thing = self._thing_at(side, level)
                if thing is None or thing["gap"] > 0 or n == len(self._levels) - 1:
                    self._beside[side] = thing
                    break
        return self._beside[side]

    def _thing_at(self, side, level):
        height = self.height
        ink, top = self._ink_beside(side, int(3.2 * height) + 4, level)
        width = ink.shape[1]
        if width < 3:
            return None
        band = ink[max(0, top - 1):top + height + 1]
        busy = band.sum(axis=0) > max(1, .06 * band.shape[0])
        # The last letter may reach out of the box the recognition gave it.
        over, reach = 0, int(.3 * height) + 1
        while over < min(width, reach) and busy[over]:
            over += 1
        if over >= reach:
            return {"gap": 0, "box": None, "over": over}
        x = over
        while x < width and not busy[x]:
            x += 1
        while x < width:
            seed = np.zeros_like(ink)
            seed[top:top + height, x] = ink[top:top + height, x]
            if seed.any():
                rest = ink.copy()
                rest[:, :x] = False
                found = _connected(rest, seed)
                left, upper, right, lower = _bounds(found)
                size = max(right - left, lower - upper)
                # Dust on the picture is no thing of its own.
                if found.sum() >= max(5, .03 * height * height) and size >= .28 * height:
                    return {"gap": x - over, "box": (left, upper - top, right, lower - top), "over": over}
                x = max(x + 1, right)
            else:
                x += 1
            while x < width and not busy[x]:
                x += 1
        return {"gap": width - over, "box": None, "over": over}

    def drawing_of(self, side, box):
        """The whole drawing a word beside the text belongs to, its ring or cap included, sized in heights of the caption's letters."""
        last = None
        for level in self._levels:
            drawing = self._drawing_at(side, box, level)
            if drawing is None:
                break
            last = drawing
            # Anything bigger has run into the scenery, so a coarser level is tried.
            if drawing["height"] < 2.3 and drawing["width"] < max(2.6, 1.7 * box[2] / self._cap):
                return {**drawing, "clear": True}
        return last and {**last, "clear": False}

    def _drawing_at(self, side, box, level):
        x, y, w, h = box
        ink, top = self._ink_beside(side, int(3.2 * self.height) + int(w) + 6, level)
        rows, columns = ink.shape
        left, right = (self.x0 - x - w, self.x0 - x) if side < 0 else (x - self.x1, x + w - self.x1)
        left, right = max(0, int(left)), min(columns, math.ceil(right))
        upper, lower = max(0, int(y) - self.y0 + top), min(rows, math.ceil(y + h) - self.y0 + top)
        if right - left < 1 or lower - upper < 2 or not ink[upper:lower, left:right].any():
            return None
        seed = np.zeros_like(ink)
        seed[upper:lower, left:right] = ink[upper:lower, left:right]
        found = _connected(ink, seed)
        x0, y0, x1, y1 = _bounds(found)
        wide, tall, cap = x1 - x0, y1 - y0, self._cap
        shape = found[y0:y1, x0:x1]
        part_y, part_x = max(1, round(tall * .27)), max(1, round(wide * .27))
        # A ring or a cap shows ink along all four of its sides.
        frame = min(shape[:part_y].any(axis=0).mean(), shape[-part_y:].any(axis=0).mean(),
                    shape[:, :part_x].any(axis=1).mean(), shape[:, -part_x:].any(axis=1).mean())
        return {
            "gap": x0,
            "height": round(tall / cap, 2),
            "width": round(wide / cap, 2),
            "frame": round(float(frame), 2),
            "capped": self._capped(ink, (x0, y0, x1, y1)),
            "spread": round(wide * tall / max(1, (right - left) * (lower - upper)), 2),
            "below": round((self.y0 + y1 - top - self._baseline) / cap, 2),
            "above": round((self.y0 + y0 - top - self._top) / cap, 2),
        }

    def _capped(self, ink, letter):
        """True for a line drawn around the letter at some distance on all four sides."""
        x0, y0, x1, y1 = letter
        rows, columns = ink.shape
        steps = range(2, max(3, int(.62 * self.height)) + 1)
        away = []
        for lines in (
            [ink[y0 - k, x0:x1] for k in steps if y0 - k >= 0],
            [ink[y1 - 1 + k, x0:x1] for k in steps if y1 - 1 + k < rows],
            [ink[y0:y1, x0 - k] for k in steps if x0 - k >= 0],
            [ink[y0:y1, x1 - 1 + k] for k in steps if x1 - 1 + k < columns],
        ):
            hit = next((k for k, line in enumerate(lines) if line.mean() >= .62), None)
            # Behind a line the ground comes back, behind the edge of a picture it does not.
            if hit is None or (hit + 1 < len(lines) - 1 and not any(line.mean() < .35 for line in lines[hit + 1:hit + 5])):
                return False
            away.append(hit + 2)
        return max(away) <= 2.6 * min(away) + 2

    def colours_of(self, box):
        """How the word in the box differs from the caption: its ground, the ground around it, its ink."""
        frame = self.frame
        x0, y0 = max(0, int(box[0])), max(0, int(box[1]))
        x1, y1 = min(frame.width, int(box[0] + box[2]) + 1), min(frame.height, int(box[1] + box[3]) + 1)
        if x1 - x0 < 2 or y1 - y0 < 3:
            return None
        pixels = frame.crop(x0, y0, x1, y1)
        ground = _median(np.concatenate([pixels[0], pixels[-1], pixels[:, 0], pixels[:, -1]]))
        ink, contrast = _ink_colour(pixels, ground, .1)
        # A disc or a cap ends a little above and under its letter, a panel goes on.
        away = max(2, int(.35 * self.height))
        over, under = max(0, y0 - away), min(frame.height, y1 + away)
        around = np.concatenate([frame.crop(x0, over, x1, over + 2).reshape(-1, 3), frame.crop(x0, under - 2, x1, under).reshape(-1, 3)])
        return {
            "ground": float(_distance(ground, self.ground)),
            "around": float(_distance(_median(around), ground)) if len(around) else 0.,
            "ink": float(np.abs(ink - self.ink).max()),
            "contrast": contrast,
            "flipped": (_luma(ink) > _luma(ground)) != (_luma(self.ink) > _luma(self.ground)),
            "height": (y1 - y0) / self.height,
        }
