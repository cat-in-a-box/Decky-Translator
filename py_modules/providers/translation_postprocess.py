# Cleans up MT output so labels keep the casing and line layout of the on-screen text, and splits
# controller glyphs and short option lists off before translation so they cache and translate as units.

import html
import re
import unicodedata
from typing import Dict, List, Optional, Tuple

_BLANK_RUN = re.compile(r"\n(?:[ \t]*\n)+")
_TRAILING_SPACES = re.compile(r"[ \t]+\n")
# A long pause written as a row of ellipsis marks comes back three dots a mark and squeezes the sentence after it
_DOT_RUN = re.compile(r"\.{7,}")
_MARK_RUN = re.compile("\u2026{3,}")
# Google writes single Hebrew words with vowel marks, which games and ordinary texts leave out
_HEBREW_POINTS = re.compile("[\u0591-\u05bd\u05bf\u05c1\u05c2\u05c4\u05c5\u05c7]")

# Gamepad and keyboard prompts that OCR reads as a leading letter before the label
_GLYPH = re.compile(r"^(LB|RB|LT|RT|ZL|ZR|L[123]|R[123]|[ABXYEFTLR])[ \t]+(?=\S)")

# A key cap after a short caption, because a capital letter alone is no word there unless the caption is all capitals
_GLYPH_TAIL = re.compile(r"[ \t]+(LB|RB|LT|RT|ZL|ZR|L[123]|R[123]|[A-Z])$")
_TAIL_WORDS = {
    "en": "AI", "es": "AEOUY", "fr": "AY", "it": "AEIO", "pt": "AEO", "ro": "AEO", "ca": "AIO", "pl": "AIOUWZ",
    "cs": "AIKOSUVZ", "sk": "AIKOSUVZ", "hr": "AIKOSU", "bs": "AIKOSU", "sl": "AIKOSUVZ", "hu": "AS", "nl": "U", "sv": "I", "da": "I", "no": "I", "tr": "O",
}

# Scripts written without spaces glue the prompt to a short caption, at either end
_CJK = "\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af"
_GLUED_HEAD = re.compile(rf"^(LB|RB|LT|RT|ZL|ZR|L[123]|R[123]|[ABXYLR])(?=[{_CJK}])")
_GLUED_TAIL = re.compile(rf"(?<=[{_CJK}])(LB|RB|LT|RT|ZL|ZR|L[123]|R[123]|[A-Z])$")
_GLUED_MAX_CHARS = 12
# A particle or the word for a key after the letter makes a sentence, which translates better whole
_GLUED_SENTENCE = re.compile(r"^(で|を|さん|ボタン|キー|スティック|[键鍵](?![\u3040-\u309f])|버튼|키|[とかや](?=[A-Z]))")

# Single letters that are real words in these source languages stay untouched there
_GLYPH_WORD_LANGS = {
    "A": {"en", "es", "it", "pt", "fr", "ro", "ca", "hu", "hr", "bs", "sk", "cs", "pl", "sr", "sl", "ru", "uk", "bg"},
    "E": {"it", "pt", "es"},
    "Y": {"es", "fr"},
}

# Key caps that OCR reads as their Cyrillic lookalikes, for the languages where that letter is no word
_CYRILLIC_KEYCAP = re.compile(r"^([тТхХеЕ])[ \t]+(?=[А-ЯЁҐЄІЇ])")
_CYRILLIC_KEYCAPS = {
    "т": ("T", {"ru", "uk", "bg"}),
    "х": ("X", {"ru", "uk", "bg"}),
    "е": ("E", {"ru", "uk"}),
}

_LABEL_MAX_CHARS = 24
_LABEL_MAX_TOKENS = 3
_UNCASED_LABEL_MAX_CHARS = 6
_SENTENCE_END = set(".!?。！？")


def _lang_code(language: str) -> str:
    return (language or "auto").split("-")[0].lower()


def _has_case(text: str) -> bool:
    return any(c.isupper() or c.islower() for c in text)


def _first_letter(text: str):
    for i, c in enumerate(text):
        if c.isalpha():
            return i, c
    return -1, ""


def _capitalize_start(text: str) -> str:
    for i, c in enumerate(text):
        if not c.isalnum():
            continue
        word = text[i:].split()[0]
        if c.islower() and not any(x.isupper() for x in word):
            return text[:i] + c.upper() + text[i + 1:]
        break
    return text


def _match_case(source: str, translation: str) -> str:
    letters = [c for c in source if c.isalpha()]
    cased = [c for c in letters if c.isupper() or c.islower()]
    # A script without case tells nothing about casing, and a Latin name or key cap inside it does not either
    if 2 * len(cased) <= len(letters):
        return _capitalize_start(translation)
    if len(cased) >= 2 and all(c.isupper() for c in cased):
        return translation.upper()
    src_idx, src_letter = _first_letter(source)
    if not src_letter.isupper():
        return translation
    # A capital after a digit says nothing about label style, German capitalizes every noun
    if any(c.isdigit() for c in source[:src_idx]):
        return translation
    dst_idx, dst_letter = _first_letter(translation)
    if dst_letter and dst_letter.islower():
        return translation[:dst_idx] + dst_letter.upper() + translation[dst_idx + 1:]
    return translation


def finalize(source: str, translation: str) -> str:
    """Casing and line layout of the translation follow the source. Never lowercases."""
    if not translation:
        return translation
    out = translation.replace("\r\n", "\n").replace("\r", "\n")
    if "\n" in out and not _BLANK_RUN.search(source or ""):
        out = _BLANK_RUN.sub("\n", out)
    out = _TRAILING_SPACES.sub("\n", out).strip()
    if not _DOT_RUN.search(source or ""):
        out = _DOT_RUN.sub("......", out)
    out = _MARK_RUN.sub("\u2026\u2026", out)
    out = _HEBREW_POINTS.sub("", out)
    if not out:
        return translation
    return _match_case(source or "", out)


_NUMBER = re.compile(r"\d+")
# A version much shorter than this has usually lost a part of the text.
_SHORTEST_SHARE = 0.35
_WORD = re.compile(r"[^\W\d_]{4,}")


def _words(text: str) -> set:
    return {w.casefold() for w in _WORD.findall(text)}


def usable_shorter(source: str, shown: str, versions: List[str]) -> List[str]:
    """The versions that say the same in less: shorter than the translation on screen, with its numbers, and really translated."""
    numbers = sorted(_NUMBER.findall(shown))
    # A word of the game's own text that the usual translation does not keep was left untranslated.
    foreign = _words(source) - _words(shown)
    out = []
    for v in versions:
        if not len(shown) * _SHORTEST_SHARE <= len(v) < len(shown) or sorted(_NUMBER.findall(v)) != numbers:
            continue
        if v.casefold() != source.casefold() and not foreign & _words(v) and v not in out:
            out.append(v)
    return out


def split_glyph(text: str, language: str) -> Tuple[str, str]:
    """Splits a button prompt off the label, ("", text) when there is none. One that stood after the caption comes back with a leading space."""
    lang = _lang_code(language)
    glued = _glued_glyph(text or "")
    if glued:
        return glued
    tail = _tail_glyph(text or "", lang)
    if tail:
        return tail
    m = _GLYPH.match(text or "")
    if m:
        token = m.group(1)
        if token in _GLYPH_WORD_LANGS and (lang == "auto" or lang in _GLYPH_WORD_LANGS[token]):
            return "", text
    else:
        m = _CYRILLIC_KEYCAP.match(text or "")
        token, langs = _CYRILLIC_KEYCAPS[m.group(1).lower()] if m else ("", ())
        if lang not in langs:
            return "", text
    rest = text[m.end():]
    if sum(1 for c in rest if c.isalpha()) < 2:
        return "", text
    return token, rest


def _tail_glyph(text: str, lang: str):
    m = _GLYPH_TAIL.search(text)
    if not m:
        return None
    rest, token = text[:m.start()], m.group(1)
    if len(rest) > _LABEL_MAX_CHARS or any(c in ".,!?:;\n" for c in rest) or sum(1 for c in rest if c.isalpha()) < 2:
        return None
    if len(token) == 1 and not any(c.islower() for c in rest) and (lang == "auto" or token in _TAIL_WORDS.get(lang, "")):
        return None
    # "I" closes plenty of short English lines
    if token == "I" and lang in ("auto", "en"):
        return None
    return " " + token, rest


def _is_label_line(line: str) -> bool:
    if not any(c.isalnum() for c in line):
        return False
    if not _has_case(line):
        return len(line) <= _UNCASED_LABEL_MAX_CHARS and not any(c in _SENTENCE_END for c in line)
    if len(line) > _LABEL_MAX_CHARS or line[-1] in ",;:":
        return False
    tokens = line.split()
    if len(tokens) > _LABEL_MAX_TOKENS:
        return False
    first = next((c for c in line if c.isalnum()), "")
    if first.isalpha() and not first.isupper():
        return False
    # A wrapped sentence ends its lines on a lowercase word, a label does not
    last = tokens[-1]
    return not (last[0].isalpha() and last[0].islower())


def split_option_list(text: str) -> List[str]:
    """Lines of a short menu or stat list, each a translation unit of its own; [] when it is prose."""
    lines = [l.strip() for l in (text or "").split("\n")]
    if len(lines) < 2 or any(not l for l in lines):
        return []
    if not all(_is_label_line(l) for l in lines):
        return []
    # One closing mark, at the very end, is one sentence wrapped over the lines
    if lines[-1][-1] in _SENTENCE_END and not any(l[-1] in _SENTENCE_END for l in lines[:-1]):
        return []
    # All capitals hide the small first letter that gives a wrapped sentence away, so only short lines pass there
    if not any(c.islower() for c in text) and any(len(l.split()) > 2 for l in lines):
        return []
    return lines


# Japanese and Chinese wrap after any letter, and a comma or a particle at the end shows that the sentence goes on
_UNSPACED = re.compile("[\u3040-\u30ff\u3400-\u9fff]")
_GOES_ON = set("\u3001\uff0cをがはにでとのへもてば")
_UNSPACED_ROW_MIN = 20
_LIST_MARK = re.compile(r"[-\u2022\u25cf\u2713]|(?:[*\u00b7\u25aa\u2023\u25e6\u203a\u00bb]|::|\d{1,3}[.)])(?:\s|$)")
_NAMED_VALUE = re.compile(r"[^:.!?\uff1a]{1,30}[:\uff1a](?:\s|$)")
_CLAUSE_MARK = re.compile(r"[,.!?\u2026\u060c\u3001\u3002\uff0c\uff01\uff1f]")
_ROW_END = _SENTENCE_END | set(":\uff1a\u2026\u061f\u0964")


def _ends_small(row: str) -> bool:
    """Whether the row stops at a word like "the" or "und", which seldom ends a sentence."""
    last = row.split()[-1]
    return last.isalpha() and len(last) <= 3 and any(c.islower() for c in last)


def _row_joiner(row: str, following: str, longest: int, prose: bool, marked: bool) -> Optional[str]:
    """What to put between two rows of one sentence, None when the next row stands on its own."""
    if row[-1] in _ROW_END or _LIST_MARK.match(following):
        return None
    if _UNSPACED.search(row[-2:]) and _UNSPACED.match(following):
        goes_on = row[-1] in _GOES_ON or len(row) >= _UNSPACED_ROW_MIN
        return "" if goes_on and len(row) >= 0.8 * longest else None
    if row[-1] == "-":
        return "" if row[-2:-1].isalnum() else " "
    if following[0].islower():
        return " "
    words, first = row.split(), following.split()[0]
    if words[0] == first or (_NAMED_VALUE.match(row) and _NAMED_VALUE.match(following)):
        return None
    if row[-1] in ",\u060c":
        return " "
    # A row that had room for the next word was not wrapped
    if len(words) < 3 or not row[-1].isalpha() or len(row) + 1 + len(first) < 0.75 * longest:
        return None
    last = words[-1]
    if not any(c.islower() for c in row + following):
        return " " if following[0].isalpha() and (marked or len(words) > 4) else None
    # German nouns and names start a row with a capital, so the small word before them has to show the wrap
    return " " if _ends_small(row) or (prose and last.isalpha() and last[0].islower()) else None


def join_wrapped(text: str) -> str:
    """Rows of one wrapped sentence as one line, while the rows of a list or a menu stay rows."""
    rows = [r.strip() for r in (text or "").split("\n") if r.strip()]
    if len(rows) < 2:
        return text
    marked = bool(_CLAUSE_MARK.search(text))
    # A menu in small letters only looks like a sentence
    if not marked and any(c.islower() for c in text) and not any(c.isupper() for c in text) and all(len(r.split()) <= 3 for r in rows):
        return text
    longest = max(map(len, rows))
    prose = any(len(a.split()) >= 3 and (b[0].islower() or _ends_small(a)) for a, b in zip(rows, rows[1:]))
    out = title = rows[0]
    # A short title over a text is no part of its sentence
    titled = title[0].isupper() and title[-1].isalpha() and len(title.split()) <= 2 and len(title) + 1 + len(rows[1].split()[0]) < 0.9 * longest
    for i, (row, following) in enumerate(zip(rows, rows[1:])):
        joiner = None if titled and i == 0 else _row_joiner(row, following, longest, prose, marked)
        out += ("\n" if joiner is None else joiner) + following
    return out


def _glued_glyph(text: str):
    head, tail = _GLUED_HEAD.match(text), _GLUED_TAIL.search(text)
    rest = text[head.end():] if head else text[:tail.start()] if tail else ""
    if len(rest) < 2 or len(rest) > _GLUED_MAX_CHARS or (head and _GLUED_SENTENCE.match(rest)) or any(c in "\u3002\u3001\uff01\uff1f!?.,\n" for c in rest):
        return None
    return (head.group(1), rest) if head else (" " + tail.group(1), rest)


def split_units(text: str, language: str) -> Tuple[str, List[str]]:
    """(glyph, units) for one OCR region: the strings that get cached and translated on their own."""
    glyph, core = split_glyph(text, language)
    units = split_option_list(core) or [core]
    return glyph, units


# Counts the recognition set apart from a caption, by the side they stand on.
def _counts(region: Dict) -> Dict[str, Dict]:
    return {side: region[side] for side in ("before", "after") if (region.get(side) or {}).get("count")}


def asked_text(region: Dict) -> str:
    """The text a region is translated by: a count goes along with its caption, for the words can depend on it."""
    counts = _counts(region)
    return " ".join(part for part in (counts.get("before", {}).get("text"), region["text"], counts.get("after", {}).get("text")) if part)


def _bare(text: str) -> str:
    return re.sub(r"[^\w+%$/]", "", unicodedata.normalize("NFKC", text)).casefold()


_FIRST_NUMBER = re.compile(r"^[\[(]?(\d[\d.,/:]*)[%x×\])）]*")
_LAST_NUMBER = re.compile(r"(?<![\d.,])[\[(（<]?[+x×%]?(\d[\d.,/:]*)[%\])）>]*$")
# The rest of a word like "1st", "24h" or "5-star". A longer rest is a word of its own that the translator glued on.
_NUMBER_TAIL = re.compile(r"[-\u2010\u2011\u2013'\u2019]|[a-z\u00aa\u00ba\u00c0-\u04ff]{1,3}(?![a-z\u00c0-\u04ff])", re.I)
_LONE_SIGN = re.compile(r"[%$€£¥](?!\d)")


def _without_count(translation: str, count: str, side: str) -> Optional[str]:
    """The translation without the count, None when it is no longer at that edge or cannot be cut out cleanly."""
    first = side == "before"
    rows = translation.split("\n")
    words = rows[0 if first else -1].split(" ")
    word = words[0 if first else -1]
    rest = ""
    if _bare(word) != _bare(count) or not _bare(count):
        # Written without a space, or with its sign on the other side.
        number = (_FIRST_NUMBER.match if first else _LAST_NUMBER.search)(word)
        if not number or _bare(number[1]) != _bare(re.sub(r"[^\d/.,:]", "", count)):
            return None
        rest = word[number.end():] if first else word[:number.start()]
        if _NUMBER_TAIL.match(rest) if first else rest.endswith(("-", "\u2010", "\u2011", "\u2013")):
            return None
    words = [rest, *words[1:]] if first else [*words[:-1], rest]
    rows[0 if first else -1] = " ".join(w for w in words if w)
    caption = "\n".join(row for row in rows if row.strip()).strip()
    return None if first and _LONE_SIGN.match(caption) else caption or None


def settle(region: Dict, translation: str) -> Dict:
    """The region with its translation. A count still at its edge is left to the game, one the translator moved goes back into the label."""
    caption = translation
    counts = _counts(region)
    for side, count in counts.items():
        # The outermost number goes first.
        for number in count["text"].split()[::1 if side == "before" else -1]:
            caption = caption and _without_count(caption, number, side)
    if caption:
        return {**region, "translatedText": finalize(region["text"], caption) if counts else caption}
    rect = dict(region["rect"])
    rect["left"] = min(rect["left"], counts.get("before", rect)["left"])
    rect["right"] = max(rect["right"], counts.get("after", rect)["right"])
    kept = {k: v for k, v in region.items() if k not in counts}
    rows = kept.pop("letters", None)
    if rows and len(rows) == 1:
        moved = region["rect"]["left"] - rect["left"]
        kept["letters"] = [{**rows[0], "text": asked_text(region), "left": 0 if "before" in counts else rows[0]["left"] + moved,
                            "right": rect["right"] - rect["left"] if "after" in counts else rows[0]["right"] + moved}]
    return {**kept, "text": asked_text(region), "rect": rect, "translatedText": translation, "joined": True}


_MARKED = re.compile(r'<b id="?(\d+)"?>(.*?)</b>', re.S)


def marked_text(region: Dict) -> str:
    """The text as html with the words in colours of their own in tags, which the translator carries along. Empty when it has none."""
    text = join_wrapped(region["text"])
    out, at = [], 0
    for n, mark in enumerate(region.get("marks") or []):
        found = re.compile(r"\s*".join(map(re.escape, mark.split()))).search(text, at) if mark.strip() else None
        if found:
            out.append(f'{html.escape(text[at:found.start()], quote=False)}<b id="{n}">{html.escape(found[0], quote=False)}</b>')
            at = found.end()
    return "".join(out) + html.escape(text[at:], quote=False) if out else ""


def marked_words(answer: str) -> List[str]:
    """What became of each marked word, an empty string for one that got lost."""
    found = [(int(n), inner) for n, inner in _MARKED.findall(answer)]
    words = [""] * (max((n for n, _ in found), default=-1) + 1)
    for n, inner in found:
        words[n] = words[n] or _HEBREW_POINTS.sub("", html.unescape(re.sub(r"<[^>]*>", "", inner))).strip(" \t\r\n.,;:!?\u3001\u3002")
    return words


def assemble(glyph: str, units: List[str], translations: List[str]) -> str:
    """Puts translated units back into one label, each with the casing and layout of its own source line."""
    parts = [finalize(u, t) for u, t in zip(units, translations)]
    out = "\n".join(parts)
    if glyph.startswith(" "):
        return f"{out}{glyph}"
    return f"{glyph} {out}" if glyph else out
