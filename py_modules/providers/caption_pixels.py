# Measures what the game draws beside a line of text: key caps, icons, counts, and the free pixels up to them.
# Runs in the OCR worker, the main plugin process has no numpy.

import math
import os
import re
import unicodedata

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


def _ground(pixels, margin=0, play=12):
    """What lies behind the letters. Heavy ones fill half of their box, and then its middle tone is neither, so the rim has a say."""
    middle = _median(pixels[margin:-margin, margin:-margin] if margin and min(pixels.shape[:2]) > 2 * margin else pixels)
    rim = np.concatenate([part.reshape(-1, 3) for part in (pixels[:2], pixels[-2:], pixels[2:-2, :2], pixels[2:-2, -2:])])
    around = _median(rim)
    if np.abs(middle - around).max() <= play or (_distance(rim, around) <= 24).mean() < .5:
        return middle
    inside = (_distance(pixels, around) <= 24).mean()
    return around if inside > max(.2, (_distance(pixels, middle) <= 24).mean()) else middle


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
    off = (pixels - _ground(pixels)).astype(np.float32)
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


_ROW_REACH = .35
_HANGING = frozenset("gjpqyруфцщ")
# In lower rows even the middle of a stroke is mixed with the ground.
_BIG_ROW = 22
_FULL = .45
_BLUR = 3.5
# Letters here stand on a baseline and only a few hang below it.
_ON_BASELINE = re.compile("^[\\u0000-\\u052f\\u1e00-\\u1fff\\u2000-\\u22ff]+$")
_TALL = re.compile("[A-ZА-ЯЁІЇЄҐΑ-Ω0-9bdfhkltßбіїёй!?()\\[\\]{}/|]")


def _part_of_next(lines, at, step):
    """How much of the next line of pixels the ink of this one still covers."""
    beyond = at + step
    if not 0 <= beyond < len(lines):
        return 0.
    columns = lines[at] >= _FULL
    part = float(lines[beyond][columns].mean()) if columns.any() else 0.
    return min(1., part) if part > .12 else 0.


def _outermost(lines, first, last, step, hop):
    """The line of pixels where the ink that runs through first..last ends on one side, None where it runs out of the crop."""
    count = min(2, lines.shape[1])
    full = np.partition(lines, -count, axis=1)[:, -count:].mean(axis=1) >= _FULL
    inside = np.flatnonzero(full[first:last]) + first
    if not inside.size:
        return None
    at = int(inside[0] if step < 0 else inside[-1])
    while True:
        ahead = next((k for k in range(1, hop + 1) if 0 <= at + k * step < len(full) and full[at + k * step]), 0)
        if not ahead:
            break
        at += ahead * step
    return at if 0 < at < len(full) - 1 else None


def _above_tails(lines, text, first, top, foot, last):
    """The baseline of a row in which so many letters hang below it that their tails were taken for the letters."""
    letters = [c for c in text if c.isalpha()]
    if not letters or sum(c in _HANGING for c in letters) < .25 * len(letters):
        return foot
    lowest = _outermost(lines, first, last, 1, 1)
    if lowest is None or lowest - foot >= .12 * (lowest + 1 - top):
        return foot
    amount, tall = lines.sum(axis=1), lowest + 1 - top
    ends = range(max(top + 1, lowest - round(.35 * tall)), lowest - round(.12 * tall) + 1)
    return max(ends, key=lambda y: amount[y] - amount[y + 1], default=foot)


def _evenly_lit(drawn):
    """Big letters shaded from top to bottom cover as much where they are darker."""
    if len(drawn) < _BIG_ROW:
        return drawn
    level = np.array([np.percentile(row[row >= _FULL], 75) if np.count_nonzero(row >= _FULL) > 2 else 1 for row in drawn])
    return np.minimum(1, drawn / level[:, None])


def _stroke(drawn):
    """How thick the lines of the letters are, in pixels: what they cover for each edge that is crossed on the way."""
    drawn = np.where(drawn < .15, 0, drawn)
    edges = float(np.abs(np.diff(np.pad(drawn, ((0, 0), (1, 1))), axis=1)).sum()) / 2
    # Thin lines blur into each other, which makes them look thicker than they are.
    return float(max(0, (float(drawn.sum()) / max(1e-3, edges)) ** 3 - _BLUR)) ** (1 / 3)


def _free_rows(frame, left, top, right, foot):
    """How far the ground of the letters goes on above and below them, the smaller of the two, in their heights."""
    height, near = foot - top, 3
    x0, x1, up, down = int(left), math.ceil(right), int(top) - near, math.ceil(foot) + near
    above = frame.crop(x0, max(0, up - math.ceil(1.2 * height)), x1, max(0, up))[::-1]
    below = frame.crop(x0, min(frame.height, down), x1, min(frame.height, down + math.ceil(1.2 * height)))
    if not above.size or not below.size:
        return 0.
    ground = _median(np.concatenate([above[:3], below[:3]]))
    free = [np.append((_distance(part, ground) <= 34).mean(axis=1) >= .78, False).argmin() for part in (above, below)]
    return (min(free) + near) / height if min(free) else 0.


def row_letters(frame, boxes, text):
    """
    Where the letters of one row stand, in parts of a pixel: [left, top, right, foot, ink, stroke, free], None where the scenery hides them.
    The foot is the baseline, or the lowest ink in scripts that have none. The ink is what the letters cover, in squares of their height,
    the stroke how thick their lines are, and free how much empty ground there is above and below, both in heights.
    """
    bx0, by0 = min(b[0] for b in boxes), min(b[1] for b in boxes)
    bx1, by1 = max(b[2] for b in boxes), max(b[3] for b in boxes)
    height = by1 - by0
    away_y, away_x = max(3, int(_ROW_REACH * height)), max(3, int(.3 * height))
    x0, y0 = max(0, int(bx0) - away_x), max(0, int(by0) - away_y)
    x1, y1 = min(frame.width, math.ceil(bx1) + away_x), min(frame.height, math.ceil(by1) + away_y)
    if height < 5 or bx1 - bx0 < 4:
        return None
    inks = [ink for ink in word_inks(frame, boxes) if ink]
    if not inks:
        return None
    pixels = frame.crop(x0, y0, x1, y1).astype(np.float32)
    first, last = max(0, int(round(by0)) - y0), min(y1 - y0, int(round(by1)) - y0)
    left, right = max(0, int(round(bx0)) - x0), min(x1 - x0, int(round(bx1)) - x0)
    ground = _ground(frame.crop(x0 + max(0, left - 2), y0 + max(0, first - 2), x0 + right + 2, y0 + last + 2), 2, 40).astype(np.float32)
    covered = np.zeros(pixels.shape[:2], np.float32)
    # Words in other colours count by how far they stand off the ground.
    for colour, _ in inks:
        way = colour.astype(np.float32) - ground
        size = float(way @ way)
        if size >= 900:
            covered = np.maximum(covered, (pixels - ground) @ way / size)
    covered = np.minimum(covered, 1)
    # The edge of a button or a rule under a heading runs through the whole row, letters never do.
    if right - left > 3 * height:
        ruled = (covered[:, left:right] >= _FULL).mean(axis=1) >= .9
        # The soft edge of such a line would pass for the foot of the letters.
        beside = np.convolve(ruled, [1, 1, 1], "same") > 0
        covered[ruled | beside & ((covered[:, left:right] >= .1).mean(axis=1) >= .9)] = 0
    if not covered.any():
        return None

    marked = unicodedata.normalize("NFD", text)
    on_baseline = bool(_ON_BASELINE.match(text))
    accents = any(unicodedata.combining(c) for c in marked)
    # Only a dot or an accent stands a crack away from the letters under it, anything else up there is the row above.
    hop = 2 if not on_baseline or accents or not _TALL.search(text) else 1
    lines = covered[:, left:right]
    top = _outermost(lines, first, last, -1, hop)
    if top is None:
        return None
    if on_baseline:
        amount = lines.sum(axis=1)
        middle = slice(max(first, top), max(first, top) + max(3, int(.7 * height)))
        body = np.flatnonzero(amount[:last + 1] >= .5 * np.median(amount[middle]))
        foot = int(body[-1]) if body.size else None
    else:
        foot = _outermost(lines, first, last, 1, 2)
    if foot is not None and on_baseline:
        foot = _above_tails(lines, text, first, top, foot, last)
    if foot is None or foot <= top:
        return None
    # A few hanging letters go on below, so only the share of the whole row counts there.
    under = float(amount[foot + 1] / max(1e-3, amount[foot])) if on_baseline and foot + 1 < len(lines) else _part_of_next(lines, foot, 1)
    under = 0. if on_baseline and under < .3 else min(1., under)
    upper, lower = top - _part_of_next(lines, top, -1), foot + 1 + under
    if not .45 * height <= lower - upper <= 1.3 * height:
        return None
    rows = covered[top:foot + 1].T
    west, east = _outermost(rows, left, right, -1, 1), _outermost(rows, left, right, 1, 1)
    west = left if west is None else west - _part_of_next(rows, west, -1)
    east = right if east is None else east + 1 + _part_of_next(rows, east, 1)
    drawn = _evenly_lit(covered[top:foot + 1, max(0, int(west) - 1):math.ceil(east) + 1])
    ink = float(drawn.sum()) / (lower - upper) ** 2
    box = x0 + west, y0 + upper, x0 + east, y0 + lower
    return [round(float(v), 2) for v in (*box, ink)] + [round(_stroke(drawn) / (lower - upper), 3), round(float(_free_rows(frame, *box)), 2)]


def turned_letters(frame, centre, width, height, tilt, text):
    """row_letters of a tilted row, counted from the corner of its box before the turn."""
    room = math.ceil(height)
    across, down = math.ceil(width) + 2 * room, math.ceil(height) + 2 * room
    turn = math.radians(tilt)
    u, v = np.arange(across) - room - width / 2, (np.arange(down) - room - height / 2)[:, None]
    x = np.clip(centre[0] + u * math.cos(turn) - v * math.sin(turn), 0, frame.width - 1.01)
    y = np.clip(centre[1] + u * math.sin(turn) + v * math.cos(turn), 0, frame.height - 1.01)
    left, top = x.astype(int), y.astype(int)
    pixels = frame.crop(left.min(), top.min(), left.max() + 2, top.max() + 2)
    dx, dy = (x - left)[..., None], (y - top)[..., None]
    left, top = left - left.min(), top - top.min()
    upper = pixels[top, left] * (1 - dx) + pixels[top, left + 1] * dx
    lower = pixels[top + 1, left] * (1 - dx) + pixels[top + 1, left + 1] * dx
    level = np.zeros((down, across, 4), np.uint8)
    level[..., :3] = np.rint(upper * (1 - dy) + lower * dy)
    letters = row_letters(Frame(level.tobytes(), across, down), [(room, room, room + width, room + height)], text)
    return letters and [round(v - room, 2) for v in letters[:4]] + letters[4:]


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
        self.ground = _ground(frame.crop(max(0, self.x0 - 2), max(0, self.y0 - 2), self.x1 + 2, self.y1 + 2), 2, 40)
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

    def parted(self, left, right):
        """Two words this far apart are two texts, unless an icon of the sentence fills the gap. The arrow of a menu is lower than one."""
        if right - left < 2.2 * self._cap:
            return False
        between = self.frame.crop(int(left) + 1, self.y0, int(right) - 1, self.y1)
        drawn = np.flatnonzero((_distance(between, self.ground) > .25 * self.contrast).any(axis=1))
        return not drawn.size or drawn[-1] + 1 - drawn[0] <= .5 * self._cap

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

    def clear_beside(self, side):
        """Free columns up to the nearest thing that is no scenery, None where there is none."""
        things = [self._thing_at(side, level, True) for level in self._levels]
        return min((t["gap"] + t["over"] for t in things if t and t["box"]), default=None)

    def _stands_out(self, side, found, top, free):
        """Tells a thing from a pattern of the ground, which runs on between it and the text."""
        left, upper, right, lower = _bounds(found)
        wide, high = (right - left) / self.height, (lower - upper) / self.height
        # A dividing line, and an icon right beside the text.
        if wide <= .3 and high >= 1.5 or .6 <= wide <= 1.8 and .6 <= high <= 1.8 and .6 < wide / high < 1.6 and free[1] - free[0] <= 1.5 * self.height and right < found.shape[1]:
            return True
        far = self._strips[side][1][:, :found.shape[1]]
        strength, between = np.percentile(far[found], 80), far[top:top + self.height, slice(*free)]
        return strength >= .7 * self.contrast or not between.size or strength >= 2.5 * np.percentile(between, 80)

    def _thing_at(self, side, level, only_clear=False):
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
                    clear = self._stands_out(side, found, top, (over, x))
                    if clear or not only_clear:
                        return {"gap": x - over, "box": (left, upper - top, right, lower - top), "over": over, "clear": clear}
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
