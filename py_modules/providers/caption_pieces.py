# Takes lines of recognised text apart: the captions to translate, and the keys, icons and counts beside them that stay with the game.
# Runs in the OCR worker, where the frame the text was read from is at hand.

import re
from statistics import median
from typing import Dict, List, Optional

from providers.caption_pixels import Caption, Frame, ink_distance, row_letters, word_inks

BEFORE, AFTER = -1, 1
_SIDES = ((BEFORE, "before"), (AFTER, "after"))

# Letters this tall are a title or a column of text set top to bottom, and no key stands beside those.
_MAX_ROW_PX = 110

# How long an icon is remembered after the last read that showed it, and after the last one that recognised it on its own.
_KEPT_MS = 3500
_KEPT_UNPROVEN_MS = 8000

_PAD_KEYS = r"LB|RB|LT|RT|ZL|ZR|L[123]|R[123]|LS|RS|LMB|RMB|MMB|F\d{1,2}"
_KEY_WORDS = (
    r"Shift|Ctrl|Control|Alt|AltGr|Esc|Escape|Tab|Enter|Return|Space|Spacebar|Backspace|Bksp|Caps|CapsLock|Del|Delete|Ins|Home|End|PgUp|PgDn"
    r"|Strg|Umschalt|Umsch|Eingabe|Leertaste|Entf|Maj|Entrée|Échap|Echap|Suppr|Inicio|Intro|Mayús|Supr|Invio|Maiusc|Canc|Пробел|Ввод"
    r"|Select|Start|Menu|View|Options|Share"
)
_KEY = re.compile(rf"^[\[(<【]?(?:{_PAD_KEYS}|{_KEY_WORDS})[\])>】]?:?$", re.I)
_LETTER = re.compile(r"^[\[(<【]?[A-ZА-ЯЁ][\])>】]?:?$")
_NUMBER = re.compile(r"^[\[(<]?[x×X+\-–−#№]?\d+(?:[.,:/×x]\d+)*[%+xX×]?[\])>.:,]?$|^\d+/\d+$")
_PUNCTUATION = set(".,!?:;…\"'“”«»„()[]-–—·。、！？「」『』（）・~〜&/")

_PAD_KEY = re.compile(rf"^[\[(<]?(?:{_PAD_KEYS})[\])>]?:?$")
_SAME_EVERYWHERE = re.compile(r"^(?:Esc|Tab|Alt|AltGr|Shift|Ctrl|Strg|Del|Ins|PgUp|PgDn):?$", re.I)
_WRITTEN_KEY = re.compile(
    r"^[\[(]?(?:Shift|Ctrl|Control|Strg|Alt|Esc|Escape|Tab|Enter|Eingabe|Space|Spacebar|Spacja|Leertaste|Пробел|Ввод|Espacio|Espace|Spazio|Espaço"
    r"|Maj|Entrée|Mayús|Umschalt|Maiusc)[\])]?$", re.I)
_BOXED = re.compile(r"^[\[<][^\[\]<>]{1,9}[\]>]$")
_HOTKEY = re.compile(r"^(?:<\W?\w{0,2}\W?>?|\[\w{1,2}\])$")
_LIST_MARK = re.compile(r"^(?:\[\d{1,2}\]|\(\d{1,2}\)|\d{1,2}[.)])$")
_SLOT = re.compile(r"^[A-Z$]\d{1,2}$")
_SIGNS = set("●■◆▸►▶•○◇□▲△▼▽★☆※☑✓⚫♦❖=∞©®◎⊕⊗✕✖✗↑↓←→+>*|")

# Single letters that are words: a key only when something is drawn around them.
_LETTER_WORDS = {
    "en": "AIOU", "es": "AEOUY", "fr": "AYÀ", "it": "AEIO", "pt": "AEOÀÉ", "ro": "AEO", "pl": "AIOUWZ", "cs": "AIKOSUVZ", "sk": "AIKOSUVZ",
    "hr": "AIKOSU", "bs": "AIKOSU", "hu": "AÉSŐ", "sv": "IÅÖ", "da": "IÅÖ", "no": "IÅ", "tr": "O", "ru": "АВИКОСУЯ", "uk": "АВЗІЙОУЯЄЇ", "bg": "АВИОСУЯ", "el": "ΗΟΩ",
}
# Widest a letter gets against its height, anything wider is a drawing read as that letter.
_LETTER_WIDTH = {"W": 1.45, "M": 1.35}
_HAN_KANA = re.compile("[\u3040-\u30ff\u3400-\u9fff]")

_GLUED_SIGNS = "●■◆▸►▶○◇□▲△▼▽◎＋"
_UNSPACED = "\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af"
_GLUED = (
    re.compile(rf"^((?:LB|RB|LT|RT|ZL|ZR|L[123]|R[123]|[A-Z0-9]|[{_GLUED_SIGNS}]):?)(?=[:：]?[{_UNSPACED}])"),
    re.compile(rf"(?<=[{_UNSPACED}])((?:LB|RB|LT|RT|ZL|ZR|L[123]|R[123]|[A-Z+]|[{_GLUED_SIGNS}]):?)$"),
)


def _own_script(text: str) -> bool:
    """Scripts where one or two characters are a word."""
    return any("\u3040" <= c <= "\u9fff" or "\uac00" <= c <= "\ud7af" or "\u0600" <= c <= "\u06ff" or "\u0900" <= c <= "\u0e7f" for c in text)


def _kind_of(text: str) -> Optional[str]:
    """What a word at the edge of a caption could be besides text, None for a plain word."""
    if _KEY.match(text) and not (text.islower() and len(text) > 2):
        return "key"
    if _LETTER.match(text):
        return "letter"
    if _NUMBER.match(text):
        return "number"
    if not any(c.isalnum() for c in text):
        return None if set(text) <= _PUNCTUATION else "sign"
    if len(text) <= 2 and not text.islower() and not _own_script(text):
        return "odd"
    return None


class _Word:
    __slots__ = ("text", "box", "spaced", "kind", "letters", "to_next")

    def __init__(self, text, box, spaced):
        self.text, self.box, self.spaced = text, box, spaced
        self.kind = _kind_of(text)
        self.letters = sum(map(str.isalpha, text))
        self.to_next = None


def _bounds(words):
    return [min(w.box[0] for w in words), min(w.box[1] for w in words), max(w.box[2] for w in words), max(w.box[3] for w in words)]


def _letters(words) -> int:
    return sum(w.letters for w in words)


def _first_letter(text: str) -> str:
    return next((c for c in text if c.isalpha()), "")


def _unglued(text, box, letters, spaced) -> List[_Word]:
    """One recognised word as several where a key or an icon is stuck to it, cut at the boxes of its letters."""
    x, y, w, h = box
    whole = [_Word(text, [x, y, x + w, y + h], spaced)]
    if len(text) < 2:
        return whole
    cuts = {0, len(text)}
    for i, c in enumerate(text):
        if c in _GLUED_SIGNS:
            cuts |= {i, i + 1}
    for glued in (_GLUED[0].match(text), _GLUED[1].search(text)):
        if glued:
            cuts |= {glued.start(), glued.end()}
    if text[0] in ":：" and len(text) > 2:
        cuts.add(1)
    for i in sorted(cuts):
        if 0 < i < len(text) - 1 and text[i] in ":：":
            cuts.add(i + 1)
    if len(cuts) == 2:
        return whole
    if len(letters) != len(text):
        widths = [1 if _own_script(c) or c in _GLUED_SIGNS else .35 if c in ":：.,il1|" else .62 for c in text]
        unit, at, letters = w / sum(widths), x, []
        for width in widths:
            letters.append((at, y, width * unit, h))
            at += width * unit
    out = []
    edges = sorted(cuts)
    for a, b in zip(edges, edges[1:]):
        part = letters[a:b]
        out.append(_Word(text[a:b], [min(v[0] for v in part), min(v[1] for v in part), max(v[0] + v[2] for v in part), max(v[1] + v[3] for v in part)],
                         spaced and b == len(text)))
    return out


_SAME_INK = 11
# Words this much paler than the clearest one of their line are not trusted with a colour of their own.
_PALE = .2


def _inks(frame, words) -> List[list]:
    """The words of a row as [text, colour] parts. A word whose colour cannot be told goes along with the one before it."""
    inks = word_inks(frame, [w.box for w in words])
    strongest = max((ink[1] for ink in inks if ink), default=0)
    parts: List[dict] = []
    for word, ink in zip(words, inks):
        size = sum(map(str.isalnum, word.text))
        colour = ink[0] if ink and size and ink[1] >= _PALE * strongest else None
        last = parts[-1] if parts else None
        if not last or (colour is not None and last["colour"] is not None and ink_distance(colour, last["colour"]) >= _SAME_INK):
            parts.append({"text": "", "colour": colour, "size": size})
            last = parts[-1]
        elif colour is not None:
            known = last["size"] if last["colour"] is not None else 0
            last["colour"] = colour if not known else (last["colour"] * known + colour * size) / (known + size)
            last["size"] = known + size
        last["text"] += word.text + (" " if word.spaced else "")
    if not parts or parts[0]["colour"] is None:
        return []
    return [[p["text"].strip(), "%02x%02x%02x" % tuple(int(round(v)) for v in p["colour"])] for p in parts]


class _Look:
    """Everything known about one word at the edge of a caption."""

    def __init__(self, word, side, core, caption, space, language):
        self.text, self.kind, self.side = word.text, word.kind or "odd", side
        self.core = " ".join(w.text for w in core)
        self.words = len(core)
        self.language = language
        left, _, right, _ = _bounds(core)
        x0, y0, x1, y1 = word.box
        box = (x0, y0, x1 - x0, y1 - y0)
        self.caption = caption
        self.height = caption.height
        self.contrast = caption.contrast
        # Distances are counted in heights of the line, the usual space between words included.
        self.boxes_apart = (left - x1 if side == BEFORE else x0 - right) / caption.height
        self.space = space
        self.colours = caption.colours_of(box)
        self.thing = caption.thing_beside(side)
        self.drawing = caption.drawing_of(side, box)

    @property
    def clear(self) -> bool:
        return bool(self.drawing and self.drawing["clear"])

    @property
    def drawn_gap(self) -> float:
        return self.drawing["gap"] / self.height

    @property
    def gap(self) -> float:
        if self.clear:
            # An underline brings the drawing closer than the word is.
            return max(self.drawn_gap, self.boxes_apart if self.boxes_apart >= 1.2 else 0)
        return max(self.boxes_apart, (self.thing or {}).get("gap", 0) / self.height)

    @property
    def ink(self) -> float:
        return self.colours["ink"]

    # A letter that is still fading in is paler than its line, and that is no colour of its own.
    @property
    def solid(self) -> bool:
        return self.colours["contrast"] >= .42 * self.contrast

    @property
    def other_colour(self) -> bool:
        return self.solid and self.ink >= max(30, .25 * self.contrast)

    @property
    def is_word(self) -> bool:
        return self.text.strip(":") in _LETTER_WORDS.get(self.language, "")


def _is_icon(box, height) -> bool:
    """Something about as big as a letter and as wide as tall, not the wall of a panel."""
    wide, high = (box[2] - box[0]) / height, (box[3] - box[1]) / height
    return .5 <= wide <= 2 and .5 <= high <= 1.9 and .5 < wide / high < 2


def _drawn(look: _Look) -> Optional[str]:
    """The picture alone says that this is an icon or a key cap and no letter of the line."""
    text, side, colours, d, clear = look.text, look.side, look.colours, look.drawing, look.clear
    bare = text.strip("[]()<>:.,")
    single = len(bare) == 1
    thin = single and bare in "I1l|"
    if len(bare) > 3:
        return None
    if len(bare) >= 2 and bare.isalpha() and not _PAD_KEY.match(text) and not _SAME_EVERYWHERE.match(text):
        return None
    initial = len(text) == 2 and text[1] == "." and text[0].isalpha()

    ground, around = colours["ground"], colours["around"]
    own_ground = min(ground, around) >= 35 and ground + around >= 90 and (colours["flipped"] or look.ink >= 60)
    if own_ground and (not thin or (bare == "1" and look.ink >= look.contrast)) and (not clear or (d["height"] <= 2.1 and d["frame"] >= .6)):
        return "disc"
    if d and d["capped"] and d["height"] <= 1.5:
        return "cap"
    sticks_out = d and d["below"] >= .08 and d["above"] <= -.04
    # The colon after a key sits against its ring.
    framed = d and d["frame"] >= (.5 if text.endswith(":") else .72)
    if sticks_out and framed and (single or bare.isdigit() or _PAD_KEY.match(text)) and (clear or d["frame"] >= .85) \
            and d["width"] <= 2.6 and 1.15 <= d["height"] <= 2.7 and .7 <= d["width"] / d["height"] <= 1.9 and d["spread"] >= 1.3:
        return "ring"
    # The right half of a ring reads as a bracket.
    if len(text) == 2 and text[0].isupper() and text[1] == ")" and side == BEFORE \
            and (not clear or d["height"] >= 1.4 or look.drawn_gap - look.boxes_apart >= .35):
        return "ring"
    if clear and single and not initial and d["width"] <= 2.4:
        if 1.1 <= d["height"] <= 2.2 and d["below"] >= .06 and d["above"] <= -.05 and (
                (d["spread"] >= 1.5 and d["frame"] >= .66)
                or (d["spread"] >= 1.35 and d["frame"] >= .5 and look.ink >= .8 * look.contrast)):
            return "ring"
        # The letter stands clearly apart, yet ink around it reaches much closer.
        if look.boxes_apart >= 1.6 * look.space and look.boxes_apart - look.drawn_gap >= .25 and d["spread"] >= 1.6 and d["height"] <= 2:
            return "ring"
    if text.endswith(":") and len(text) == 2 and clear and d["height"] >= 1.1 and d["spread"] >= 1.35 and d["below"] >= .2 and d["above"] < 0:
        return "ring"
    if clear and d["height"] >= 1.5 and look.ink >= .8 * look.contrast and d["spread"] <= 2 \
            and 2 <= len(text) <= 3 and any(c.isdigit() for c in text) and text[0] not in "+-":
        return "badge"
    if clear and not thin and len(text) == 1 and text.isalnum() and .7 <= d["height"] <= 1.4 and d["spread"] <= 1.35 and _too_wide(text, d):
        return "shape"
    return None


def _too_wide(letter, drawing) -> bool:
    return drawing["width"] / drawing["height"] >= 1.2 * _LETTER_WIDTH.get(letter, 1.05)


# What a decision was based on, where "flow" and "letter" mean that only distance and colour were missing.
def _decide(look: _Look):
    """('icon', 'key' or 'count', why) for a thing of its own, (None, why) for a part of the text."""
    text, kind, side, d, clear = look.text, look.kind, look.side, look.drawing, look.clear
    gap, space = look.gap, look.space
    spaces = gap / space
    drawn = _drawn(look)
    core = look.core.lstrip()
    lower = _first_letter(core).islower()

    if kind == "sign":
        if text in ("<<", ">>", "«", "»") or not set(text) & _SIGNS:
            return None, "mark"
        # A dot as small as a list mark belongs to its row, an icon is as tall as a small letter.
        if set(text) <= set("•*·") and not (d and (d["height"] >= .55 or not clear)):
            return None, "bullet"
        return "icon", "sign"

    if side == BEFORE:
        if core[:1] in ("-", "–", "—") and not drawn:
            return None, "list"
        if _LIST_MARK.match(text) and drawn not in ("disc", "cap"):
            return None, "list"
    if len(text) == 1 and text.isalpha() and core[:1] == "(" and drawn not in ("disc", "cap"):
        return None, "code"
    if _BOXED.match(text) and not text.strip("[]<>").isdigit() and (kind == "key" or len(text) <= 4) \
            and not (side == AFTER and text.startswith("[") and kind != "letter"):
        return "key", "boxed"
    if side == AFTER and _HOTKEY.match(text) and gap >= .25:
        return "key", "hotkey"
    if _PAD_KEY.match(text) and not text.startswith("("):
        return "key", "pad"
    if text.startswith("(") or (text.endswith(")") and kind == "letter" and not drawn):
        return None, "brackets"
    # A number before a small letter is a part of the phrase.
    phrase = kind == "number" and side == BEFORE and lower
    if phrase and drawn not in ("cap", "ring"):
        return None, "phrase"
    if drawn in ("shape", "disc") and len(text) == 1 and look.is_word \
            and not (clear and (_too_wide(text, d) if drawn == "shape" else d["frame"] >= .6)):
        return None, "word"
    if drawn:
        return "icon", drawn

    if kind == "number":
        if text[-1] in ",;":
            return None, "phrase"
        # Something else is drawn between the two.
        thing = look.thing
        if thing and thing["box"] and clear and thing["box"][2] <= d["gap"] - 1 and thing["gap"] > 0 and look.boxes_apart > .5:
            return "count", "between"
        if look.colours["height"] >= 1.55 and len(text) > 1:
            return "count", "size"
        # A number behind a comma and an icon is a count, but in the colour of the text it would be a year.
        if side == AFTER and look.core.rstrip().endswith(",") and look.boxes_apart >= .35 and look.ink >= .35 * look.contrast and look.solid:
            return "count", "comma"
        # In small print one pixel makes a space look wide, so the word's own box has to stand off as well.
        if spaces >= 1.6 and gap >= .56 and (look.boxes_apart >= 1.2 * space or gap >= 1.2):
            return "count", "apart"
        if look.other_colour and spaces >= 1.5 and gap >= .6:
            return "count", "colour"
        return None, "flow"

    if kind == "key" and not _SAME_EVERYWHERE.match(text):
        return None, "word"
    if _SLOT.match(text) and look.boxes_apart >= max(.56, 1.6 * space):
        return "count", "slot"
    if len(text.strip(":.")) > 1 and kind != "key":
        return None, "odd"
    if text.endswith("."):
        return None, "initial"
    # A letter far off in quite another colour needs no outline that can be told from the scenery.
    far, strong = (2.2, 1.) if side == AFTER else (1.5, .8)
    if len(text) == 1 and look.boxes_apart >= far * space and look.ink >= strong * look.contrast and look.solid \
            and look.contrast >= 40 and (side == AFTER or look.words <= 4):
        return "key", "colour"
    if (look.is_word and spaces < 1.8) or (side == BEFORE and look.words > 4):
        return None, "word"
    if look.other_colour and spaces >= 1.4 and clear:
        return "key", "colour"
    return None, "letter"


class _Found:
    """What was taken off one end of a caption, the word next to the text first."""

    def __init__(self, word, kind, why):
        self.words, self.kind, self.why = [word], kind, {why}
        self.mark = word.text
        self.x, self.y = (word.box[0] + word.box[2]) / 2, (word.box[1] + word.box[3]) / 2


class _Rejected:
    """The word next to the text that stayed a part of it."""

    def __init__(self, look, word, why):
        self.text, self.kind, self.why = word.text, word.kind, why
        self.gap, self.height = max(look.boxes_apart, 0), look.height
        self.x, self.y = (word.box[0] + word.box[2]) / 2, (word.box[1] + word.box[3]) / 2


class _Piece:
    """One caption: its words, its box, and per side what stands there."""

    def __init__(self, words, whole):
        self.words, self.whole = words, whole
        self.box = _bounds(words)
        self.sides: Dict[int, dict] = {}
        self.found: Dict[int, _Found] = {}
        self.rejected: Dict[int, _Rejected] = {}

    @property
    def text(self):
        return "".join(w.text + (" " if w.spaced else "") for w in self.words).strip()


class _Page:
    """All lines of one frame."""

    def __init__(self, frame, lines, language):
        self.frame, self.lines, self.language = frame, lines, language
        self._captions = {}
        self._plain = {}
        self._plain_boxes = {}
        self._kept_gap = {}
        # The usual space of the screen stands in for captions of one word.
        self._spaces = [
            (w["box"][3], (v["box"][0] - w["box"][0] - w["box"][2]) / max(1, w["box"][3]))
            for line in lines for w, v in zip(line["words"], line["words"][1:])
            if w["spaced"] and len(w["text"]) > 2 and len(v["text"]) > 2 and v["box"][0] > w["box"][0]
        ]

    def _caption(self, words) -> Caption:
        box = tuple(_bounds(words))
        if box not in self._captions:
            self._captions[box] = Caption(self.frame, box)
        return self._captions[box]

    def _space(self, core, caption) -> float:
        # No spaces in the script itself: what stands apart there stands apart on purpose.
        if any(_HAN_KANA.search(w.text) for w in core):
            return .4
        own = [w.to_next for w in core[:-1] if w.spaced and w.to_next is not None]
        near = [gap for height, gap in self._spaces if .6 * caption.height < height < 1.6 * caption.height]
        own = median(own) / caption.height if own else 0
        usual = median(near) if len(near) >= 3 else 0
        return min(max(max(own, usual) if own or usual else .35, .2), 1.)

    def _look(self, core, word, side) -> Optional[_Look]:
        caption = self._caption(core)
        look = _Look(word, side, core, caption, self._space(core, caption), self.language)
        return look if look.colours else None

    def _split(self, words):
        """Cuts a row of button hints at the icons inside it. An icon goes with the caption it stands closer to."""
        cuts = []
        for i in range(1, len(words) - 1):
            word, left, right = words[i], words[i - 1], words[i + 1]
            if not word.kind or (left.kind and i == 1) or _letters(words[:i]) < 2 or _letters(words[i + 1:]) < 2:
                continue
            look = self._look(words[i + 1:i + 4], word, BEFORE)
            kind, why = _decide(look) if look else (None, None)
            if kind not in ("icon", "key") or why not in ("disc", "cap", "ring", "pad", "sign") or word.text in ("+", "=", "|", "*", "-", "•"):
                continue
            to_left, to_right, height = word.box[0] - left.box[2], right.box[0] - word.box[2], word.box[3] - word.box[1]
            named = _own_script(left.text + right.text) and right.text[:1] in ":："
            # Inside a sentence it has one space on either side.
            if not named and (max(to_left, to_right) < .75 * height or max(to_left, to_right) < 1.5 * min(to_left, to_right)):
                continue
            cuts.append(i if named or to_left >= to_right else i + 1)
        caption = self._caption(words)
        for i in range(1, len(words)):
            left, right = words[i - 1], words[i]
            if not left.kind and not right.kind and min(_letters(words[:i]), _letters(words[i:])) >= 2 and caption.parted(left.box[2], right.box[0]):
                cuts.append(i)
        edges = sorted({0, *cuts, len(words)})
        return [words[a:b] for a, b in zip(edges, edges[1:])]

    def _written_key_at(self, words) -> Optional[int]:
        """Where a key written out in words starts when it comes after its caption."""
        for i in range(len(words) - 1, max(1, len(words) - 3) - 1, -1):
            head, tail = "".join(w.text for w in words[:i]), words[i:]
            inside_brackets = sum(head.count(c) for c in "[(") > sum(head.count(c) for c in "])")
            if inside_brackets or _letters(words[:i]) < 2 or not any(_WRITTEN_KEY.match(w.text) for w in tail) \
                    or any(w.text[-1:] in ".,!?:" for w in tail):
                continue
            look = self._look(words[:i], words[i], AFTER)
            if look and ((look.boxes_apart >= max(.42, 1.5 * look.space))
                         or (look.ink >= .22 * look.contrast and look.boxes_apart >= 1.15 * look.space)):
                return i
        return None

    def _strip(self, words, forced):
        """Takes the things at both ends off the words."""
        a, b = 0, len(words)
        while a < b and words[a].kind:
            a += 1
        while b > a and words[b - 1].kind:
            b -= 1
        found, rejected = {}, {}
        if _letters(words[a:b]) < 2:
            return words, found, rejected
        for side, order in ((BEFORE, range(a - 1, -1, -1)), (AFTER, range(b, len(words)))):
            for n in order:
                look = self._look(words[a:b], words[n], side)
                kind, why = _decide(look) if look else (None, None)
                if not kind and look and side not in rejected:
                    rejected[side] = _Rejected(look, words[n], why)
                if not kind and side in forced and n == order[0]:
                    kind, why = forced[side]
                    rejected.pop(side, None)
                if kind:
                    if side in found:
                        found[side].words.append(words[n])
                        found[side].why.add(why)
                    else:
                        found[side] = _Found(words[n], kind, why)
                    continue
                # A part of the text, and with it everything between it and the words.
                if side == BEFORE:
                    a = n
                else:
                    b = n + 1
                found.pop(side, None)
        # The colon between a key and its caption stays with the key.
        if b - a > 1 and words[a].text in (":", "：") and a == (len(found[BEFORE].words) if BEFORE in found else 0):
            if BEFORE in found:
                found[BEFORE].words.insert(0, words[a])
            else:
                found[BEFORE] = _Found(words[a], "icon", "colon")
            a += 1
        return words[a:b], found, rejected

    def _piece(self, words, found, whole, written_key=None, head=None) -> _Piece:
        piece = _Piece(words, whole)
        piece.found = found
        caption = self._caption(words)
        left, right = piece.box[0], piece.box[2]
        for side, _ in _SIDES:
            if side == AFTER and written_key:
                box = _bounds(written_key)
                piece.sides[side] = {"gap": box[0] - right, "left": box[0], "right": box[2], "text": " ".join(w.text for w in written_key), "apart": True}
                continue
            if side == BEFORE and head:
                piece.sides[side] = {"gap": left - head[-1].box[2]}
                continue
            thing, taken, free = caption.thing_beside(side), found.get(side), None
            if thing and thing["box"] and thing["gap"] >= 1 and caption.noise < .42 * caption.contrast:
                x0, y0, x1, y1 = thing["box"]
                if taken or max(y1 - y0, x1 - x0) >= .5 * caption.height:
                    free = thing["gap"] + thing["over"]
            if not taken:
                if free is not None:
                    piece.sides[side] = {"gap": free}
                    if _is_icon(thing["box"], caption.height):
                        piece.sides[side]["icon"] = True
                    past = free if thing["clear"] else caption.clear_beside(side)
                    if past is None or past > free + 1:
                        piece.sides[side]["past"] = past
                continue
            box = _bounds(taken.words)
            room = left - box[2] if side == BEFORE else box[0] - right
            measured = [v for v in (free, room) if v is not None and v >= 1]
            gap = min(measured) if free is not None and measured else max(0, room * .6)
            if gap < 2:
                gap = max(gap, self._kept_gap.get(side, 0))
            count = taken.kind == "count"
            # No room even for the edge of a label: the thing stays in the text.
            if gap < (2 if count else .5):
                back = taken.words[::-1] + words if side == BEFORE else words + taken.words
                return self._piece(back, {s: f for s, f in found.items() if s != side}, whole, written_key, head)
            ordered = taken.words[::-1] if side == BEFORE else taken.words
            piece.sides[side] = {"gap": gap, "left": box[0], "right": box[2], "text": " ".join(w.text for w in ordered), "count": count}
        return piece

    def _take_apart(self, line, forced=None) -> Optional[List[_Piece]]:
        words = [part for w in line["words"] for part in _unglued(w["text"], w["box"], w["letters"], w["spaced"])]
        for word, following in zip(words, words[1:]):
            word.to_next = following.box[0] - word.box[2]
        _, _, width, height = line["box"]
        # Slanted text and text that runs from right to left is left as it was read.
        if not words or abs(line["angle"]) > 3 or (len(words) > 1 and words[1].box[0] < words[0].box[0]) \
                or height > _MAX_ROW_PX or (height > 1.5 * width and _letters(words) > 1):
            return None
        pieces = []
        for part in self._split(words):
            at = self._written_key_at(part)
            written = None if at is None else part[at:]
            if written:
                part = part[:at]
            core, found, rejected = self._strip(part, forced or {})
            if written and all(_PAD_KEY.match(w.text) or _SAME_EVERYWHERE.match(w.text) for w in written):
                found[AFTER] = _Found(written[0], "key", "name")
                found[AFTER].words = written
                written = None
            piece = self._piece(core, found, len(words), written)
            piece.rejected = rejected
            pieces.append(piece)
            if written:
                name = self._piece(written, {}, len(words), head=part)
                # One row of the game stays one row.
                top, bottom = min(piece.box[1], name.box[1]), max(piece.box[3], name.box[3])
                piece.box[1], piece.box[3] = name.box[1], name.box[3] = top, bottom
                pieces.append(name)
        return pieces

    def _lone_kind(self, index) -> Optional[str]:
        """What a line is that holds nothing but a key, an icon or a count next to another line."""
        words = self._plain_words(index)
        if not words or len(words) > 3 or not all(w.kind for w in words):
            return None
        if all(_PAD_KEY.match(w.text) or (w.kind == "sign" and set(w.text) & _SIGNS) for w in words):
            return "key"
        nearest = self._nearest(index, ((other, self._plain_box(i)) for i, other in enumerate(map(self._plain_words, range(len(self.lines))))
                                        if i != index and _letters(other) >= 2))
        if not nearest:
            return None
        _, side, other = nearest
        look = self._look(other[:3], words[-1], side) if side == BEFORE else self._look(other[-3:], words[0], side)
        if not look:
            return None
        # A letter read as a line of its own and well off the caption is a key, also where its ring is lost in the panel.
        apart = len(words) == 1 and words[0].kind == "letter" and look.boxes_apart >= 1.3 * look.space
        return _decide(look)[0] or ("icon" if apart else None)

    def _nearest(self, index, others):
        """(gap, side, other) for the closest of the others in the row of a line, the side being where the line stands from there."""
        x0, y0, x1, y1 = self._plain_box(index)
        nearest = None
        for other, (left, top, right, bottom) in others:
            height = bottom - top
            if min(y1, bottom) - max(y0, top) < .4 * min(y1 - y0, height):
                continue
            for side, gap in ((BEFORE, left - x1), (AFTER, x0 - right)):
                if -.2 * height <= gap <= 1.3 * height and (nearest is None or gap < nearest[0]):
                    nearest = gap, side, other
        return nearest

    def _stand_beside(self, pieces, lone):
        """A key that came as a line of its own stands beside its caption like one that was read with it."""
        captions = [(p, p.box) for parts, alone in zip(pieces, lone) if not alone for p in parts or []]
        for i, alone in enumerate(lone):
            nearest = self._nearest(i, captions) if alone else None
            if not nearest:
                continue
            gap, side, piece = nearest
            known = piece.sides.get(side, {"gap": gap})
            if "text" not in known:
                left, top, right, bottom = self._plain_box(i)
                # The ring around a letter comes closer than the letter.
                drawing = self._caption(piece.words).drawing_of(side, (left, top, right - left, bottom - top))
                gap = min(gap, drawing["gap"]) if drawing and drawing["clear"] else gap * .6
                piece.sides[side] = {"gap": max(0, min(gap, known["gap"])), "left": left, "right": right,
                                     "text": " ".join(w.text for w in self._plain_words(i))}

    def whole_line(self, index) -> dict:
        """A line that is not taken apart. On a slope the boxes of its words do not tell which pixels are theirs."""
        line = self.lines[index]
        words = [_Word(w["text"], [x, y, x + width, y + height], w["spaced"]) for w in line["words"] for x, y, width, height in (w["box"],)]
        return {"text": line["text"], "box": self._plain_box(index) if words else None, "cut": False,
                "inks": _inks(self.frame, words) if words and abs(line["angle"]) <= 3 else [],
                "letters": row_letters(self.frame, [w.box for w in words], line["text"]) if words and abs(line["angle"]) <= 3 else None}

    def _plain_words(self, index):
        if index not in self._plain:
            boxes = [(w["text"], w["box"]) for w in self.lines[index]["words"]]
            self._plain[index] = [_Word(text, [x, y, x + w, y + h], False) for text, (x, y, w, h) in boxes]
        return self._plain[index]

    def _plain_box(self, index):
        if index not in self._plain_boxes:
            self._plain_boxes[index] = _bounds(self._plain_words(index))
        return self._plain_boxes[index]

    def _agree_in_columns(self, pieces):
        """Rows of a list decide alike: the same letter under a drawn one, a number under one set apart."""
        found = [(i, side, f) for i, parts in enumerate(pieces) for p in parts or [] for side, f in p.found.items()]
        for i, parts in enumerate(pieces):
            forced = {}
            for piece in parts or []:
                for side, r in piece.rejected.items():
                    if r.why not in ("flow", "letter") or r.gap < .2:
                        continue
                    for j, other_side, f in found:
                        if j == i or side != other_side or abs(f.x - r.x) > .9 * r.height or abs(f.y - r.y) > 7 * r.height:
                            continue
                        if r.kind == "letter" and f.mark == r.text and f.why & {"shape", "ring", "disc", "cap", "colour"}:
                            forced[side] = "icon", "column"
                        if r.kind == "number" and f.kind == "count" and r.gap >= .25 and f.why & {"apart", "colour", "size", "between"}:
                            forced[side] = "count", "column"
            if forced:
                pieces[i] = self._take_apart(self.lines[i], forced)

    def _keep_sentences(self, pieces):
        """A thing at the end of a row that a sentence runs through goes back into the text."""
        for i, parts in enumerate(pieces):
            if not parts:
                continue
            after, before = parts[-1].found.get(AFTER), parts[0].found.get(BEFORE)
            if after and "between" not in after.why and (after.kind == "count" or self._is_running(parts[-1].words)) and self._goes_on_below(i, parts):
                pieces[i] = None
            elif before and before.kind != "count" and _first_letter(parts[0].text).islower() and self._came_from_above(i, parts):
                pieces[i] = None

    @staticmethod
    def _is_running(words) -> bool:
        return len(words) >= 3 and words[-1].text[-1:] not in ".!?:;…"

    def _goes_on_below(self, index, parts) -> bool:
        x0, y0, x1, y1 = parts[0].box[0], parts[-1].box[1], parts[-1].box[2], parts[-1].box[3]
        height = y1 - y0
        for i, line in enumerate(self.lines):
            x, y, width, _ = line["box"]
            if i != index and .7 * height <= y - y0 <= 2.1 * height and abs(x - x0) <= 1.5 * height \
                    and width > .5 * (x1 - parts[-1].box[0]) and _first_letter(line["text"]).islower():
                return True
        return False

    def _came_from_above(self, index, parts) -> bool:
        words = [w for p in parts for w in p.words] + parts[0].found[BEFORE].words
        x0, y0, _, y1 = _bounds(words)
        height = y1 - y0
        for i, line in enumerate(self.lines):
            x, y, _, _ = line["box"]
            if i != index and .7 * height <= y0 - y <= 2.1 * height and abs(x - x0) <= 1.5 * height and self._is_running(self._plain_words(i)):
                return True
        return False

    def read(self, memory, now):
        pieces = [self._take_apart(line) for line in self.lines]
        lone = [self._lone_kind(i) for i in range(len(self.lines))]
        self._agree_in_columns(pieces)
        self._recall(pieces, lone, memory, now)
        self._keep_sentences(pieces)
        self._stand_beside(pieces, lone)
        return pieces, lone

    def _recall(self, pieces, lone, memory, now):
        """What stood here a moment ago is still there, however this read spells it."""
        memory[:] = [m for m in memory if now - m["seen"] < _KEPT_MS and now - m["proven"] < _KEPT_UNPROVEN_MS]
        recalled = set()
        for i, line in enumerate(self.lines):
            words = self._plain_words(i)
            if lone[i] or not words or not all(w.kind for w in words):
                continue
            x, y, w, h = line["box"]
            known = next((m for m in memory if abs(m["x"] - x - w / 2) <= .6 * h and abs(m["y"] - y - h / 2) <= .6 * h), None)
            if known:
                lone[i] = known["kind"]
                recalled.add(i)
        for i, parts in enumerate(pieces):
            forced = {}
            for piece in parts or []:
                for side, r in piece.rejected.items():
                    known = next((m for m in memory if m["side"] == side and abs(m["x"] - r.x) <= .6 * r.height and abs(m["y"] - r.y) <= .6 * r.height), None)
                    if known:
                        forced[side] = known["kind"], "recalled"
                        self._kept_gap[side] = known["gap"]
            if forced:
                pieces[i] = self._take_apart(self.lines[i], forced)
            self._kept_gap = {}

        def remember(side, x, y, gap, kind, proven):
            old = next((m for m in memory if m["side"] == side and abs(m["x"] - x) < 12 and abs(m["y"] - y) < 12), None)
            if old:
                memory.remove(old)
            memory.append({"side": side, "x": x, "y": y, "gap": gap, "kind": kind, "seen": now,
                           "proven": now if proven or not old else old["proven"]})

        # A key that came as a line of its own may come glued to its caption next time.
        for i, line in enumerate(self.lines):
            if lone[i]:
                x, y, w, h = line["box"]
                for side, _ in _SIDES:
                    remember(side, x + w / 2, y + h / 2, max(2, .2 * h), "count" if lone[i] == "count" else "icon", i not in recalled)
        for parts in pieces:
            for piece in parts or []:
                for side, f in piece.found.items():
                    if "name" not in f.why and side in piece.sides:
                        remember(side, f.x, f.y, piece.sides[side]["gap"], "count" if f.kind == "count" else "icon", f.why != {"recalled"})


class CaptionReader:
    """Keeps what it found for a few seconds, so that an icon the next read spells differently stays an icon."""

    def __init__(self):
        self._memory: List[dict] = []

    def read(self, rgba, width: int, height: int, lines: List[dict], language: str, now_ms: float) -> List[List[dict]]:
        """
        lines: text, box (x, y, width, height), angle and words (text, box, spaced, letters) of every recognised line.
        Returns per line the captions in it, none at all for a lone key or count.
        A caption has text, box (left, top, right, bottom), cut when it is not the whole line, inks: [text, colour] parts of the row,
        and before / after: gap in px, and for a thing that was read its left, right, text, count and apart.
        """
        page = _Page(Frame(rgba, width, height), lines, (language or "").split("-")[0].lower())
        pieces, lone = page.read(self._memory, now_ms)
        out = []
        for i, (parts, alone) in enumerate(zip(pieces, lone)):
            if alone:
                out.append([])
            elif not parts:
                out.append([page.whole_line(i)])
            else:
                out.append([{"text": p.text, "box": p.box, "cut": len(p.words) < p.whole, "inks": _inks(page.frame, p.words),
                             "letters": row_letters(page.frame, [w.box for w in p.words], p.text),
                             **{name: p.sides[side] for side, name in _SIDES if side in p.sides}} for p in parts])
        return out
