# Drops OCR regions that can't be text in the input language (icons read as glyphs, pure punctuation) and fixes wrong-script lookalike letters.

import logging
import re
import unicodedata
from collections import Counter
from functools import lru_cache
from typing import List

logger = logging.getLogger(__name__)

_LATIN_LANGS = {
    "en", "de", "fr", "es", "it", "pt", "nl", "pl", "cs", "da",
    "fi", "hu", "hr", "bs", "id", "no", "ro", "sv", "tr", "vi",
}

_LANG_SCRIPTS = {lang: frozenset({"latin"}) for lang in _LATIN_LANGS}
_LANG_SCRIPTS.update({
    "bg": frozenset({"cyrillic"}),
    "ru": frozenset({"cyrillic"}),
    "uk": frozenset({"cyrillic"}),
    "el": frozenset({"greek"}),
    "ar": frozenset({"arabic"}),
    "he": frozenset({"hebrew"}),
    "hi": frozenset({"devanagari"}),
    "th": frozenset({"thai"}),
    "ja": frozenset({"cjk"}),
    "zh": frozenset({"cjk"}),
    "ko": frozenset({"hangul", "cjk"}),
})

# Only glyphs that look identical to the target letter in common UI fonts
_TO_LATIN = {
    "А": "A", "В": "B", "Е": "E", "К": "K", "М": "M", "Н": "H", "О": "O",
    "Р": "P", "С": "C", "Т": "T", "У": "Y", "Х": "X", "Ѕ": "S", "І": "I",
    "Ј": "J",
    "а": "a", "е": "e", "к": "k", "о": "o", "р": "p", "с": "c", "у": "y",
    "х": "x", "ѕ": "s", "і": "i", "ј": "j",
    "Α": "A", "Β": "B", "Ε": "E", "Ζ": "Z", "Η": "H", "Ι": "I", "Κ": "K",
    "Μ": "M", "Ν": "N", "Ο": "O", "Ρ": "P", "Τ": "T", "Υ": "Y", "Χ": "X",
    "ο": "o", "ν": "v", "ι": "i", "κ": "k",
}
_TO_CYRILLIC = {
    "A": "А", "B": "В", "C": "С", "E": "Е", "H": "Н", "K": "К", "M": "М",
    "O": "О", "P": "Р", "T": "Т", "X": "Х", "Y": "У",
    "a": "а", "c": "с", "e": "е", "o": "о", "p": "р", "x": "х", "y": "у",
}
_TO_GREEK = {
    "A": "Α", "B": "Β", "E": "Ε", "Z": "Ζ", "H": "Η", "I": "Ι", "K": "Κ",
    "M": "Μ", "N": "Ν", "O": "Ο", "P": "Ρ", "T": "Τ", "X": "Χ", "Y": "Υ",
    "o": "ο", "v": "ν",
}
_HOMOGLYPHS = {"latin": _TO_LATIN, "cyrillic": _TO_CYRILLIC, "greek": _TO_GREEK}


@lru_cache(maxsize=4096)
def _script(ch):
    name = unicodedata.name(ch, "")
    if "KATAKANA" in name or "HIRAGANA" in name or name.startswith(("CJK", "IDEOGRAPHIC")):
        return "cjk"
    for script in ("LATIN", "CYRILLIC", "GREEK", "HANGUL", "ARABIC", "HEBREW",
                   "THAI", "DEVANAGARI"):
        if script in name:
            return script.lower()
    return "other"


_WORD_RE = re.compile(r"[^\W\d_]+")


def _fix_word(word, expected_scripts):
    # Only a word mixing the expected script with lookalikes gets fixed, so "START" inside Russian text stays as is.
    scripts = {_script(c) for c in word}
    if not (scripts & expected_scripts):
        return word
    for script in expected_scripts:
        table = _HOMOGLYPHS.get(script)
        if table and all(_script(c) == script or c in table for c in word):
            return "".join(table.get(c, c) for c in word)
    return word


def _fix_homoglyphs(text, expected_scripts):
    return _WORD_RE.sub(lambda m: _fix_word(m.group(0), expected_scripts), text)


_JUNK_SCRIPTS = {"latin", "cyrillic", "greek"}
_VOWELS = set("aeiouy" + "аеёиоуыэюяіїє" + "αεηιουω")


def _is_vowel(c):
    return unicodedata.normalize("NFD", c)[0].lower() in _VOWELS


def _is_junk(text):
    # Decorative glyph rows come back as letter salad; real words spread their letters and have vowels
    letters = [c for c in text.lower() if c.isalpha()]
    if len(letters) < 4 or len(text.split()) > 2:
        return False
    if any(_script(c) not in _JUNK_SCRIPTS for c in letters):
        return False
    if len(set(letters)) == 1:
        return True
    if len(letters) < 6:
        return False
    top = Counter(letters).most_common(1)[0][1]
    vowels = sum(1 for c in letters if _is_vowel(c))
    # 55%: a doubled consonant puts short real words at 50%
    return top >= 0.55 * len(letters) and vowels <= 0.25 * len(letters)


def _is_dot_row(text):
    # A row of dots or dashes can come back as one repeated digit between punctuation marks
    body = "".join(text.split())
    return len(body) >= 6 and len({c for c in body if c.isdigit()}) == 1


def language_scripts(language: str):
    """Scripts the language is written in, None for auto or an unknown language."""
    return _LANG_SCRIPTS.get((language or "auto").split("-")[0].lower())


def worth_translating(text: str, language: str, target: str = "") -> bool:
    """False for text that reads the same in any language: no letters, or a code such as a version number or a unit readout."""
    scripts = {_script(c) for c in text if c.isalpha()}
    if not scripts:
        return False
    expected = language_scripts(language)
    # Without the game's own script it is English already or misread, so an English reader gains nothing from a translation
    if expected and "latin" not in expected and not (scripts & expected) and (target or "").split("-")[0].lower() == "en":
        return False
    # One and two letter Latin words are real words only where the language itself is written in Latin
    if expected and "latin" not in expected and scripts == {"latin"}:
        return not any(c.isdigit() for c in text) or any(len(w) > 2 for w in _WORD_RE.findall(text))
    return True


def off_script(translated: str, source: str, target: str) -> bool:
    """True for a translation with letters but none in the reader's script: the text came back untranslated."""
    src, tgt = language_scripts(source), language_scripts(target)
    if not src or not tgt or (src & tgt):
        return False
    scripts = {_script(c) for c in translated if c.isalpha()}
    return bool(scripts) and not (scripts & tgt)


def filter_regions(regions: List, language: str) -> List:
    """Drop regions without letters or digits and, for a known language, those in a foreign script; fix lookalike letters."""
    lang = (language or "auto").split("-")[0].lower()
    expected = language_scripts(language)
    # Latin stays for non-Latin languages: HUD words and Steam UI are English and the translator handles them.
    allowed = (expected | {"latin"}) if expected else None

    kept = []
    dropped = []
    for region in regions:
        text = region.text or ""
        scripts = {_script(c) for c in text if c.isalpha()}
        if not scripts:
            if not any(c.isdigit() for c in text) or _is_dot_row(text):
                dropped.append(text)
                continue
        elif allowed:
            if not (scripts & allowed):
                dropped.append(text)
                continue
            fixed = _fix_homoglyphs(text, expected)
            if fixed != text:
                logger.debug(f"OCR homoglyph fix: {text!r} -> {fixed!r}")
                region.text = fixed
        if scripts and _is_junk(region.text):
            dropped.append(region.text)
            continue
        kept.append(region)

    if dropped:
        preview = ", ".join(repr(t[:40]) for t in dropped[:5])
        logger.info(
            f"OCR filter dropped {len(dropped)}/{len(regions)} regions "
            f"(lang={lang}): {preview}"
        )
    return kept
