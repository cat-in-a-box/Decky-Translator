# Drops OCR regions that can't be text in the input language (icons read as glyphs, digit-only labels) and fixes wrong-script lookalike letters.

import logging
import unicodedata
from functools import lru_cache
from typing import List

logger = logging.getLogger(__name__)

_LATIN_LANGS = {
    "en", "de", "fr", "es", "it", "pt", "nl", "pl", "cs", "da",
    "fi", "hu", "hr", "no", "ro", "sv", "tr", "vi",
}

_LANG_SCRIPTS = {lang: frozenset({"latin"}) for lang in _LATIN_LANGS}
_LANG_SCRIPTS.update({
    "bg": frozenset({"cyrillic"}),
    "ru": frozenset({"cyrillic"}),
    "uk": frozenset({"cyrillic"}),
    "el": frozenset({"greek"}),
    "ar": frozenset({"arabic"}),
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
    for script in ("LATIN", "CYRILLIC", "GREEK", "HANGUL", "ARABIC",
                   "THAI", "DEVANAGARI"):
        if script in name:
            return script.lower()
    return "other"


def _fix_homoglyphs(text, expected_scripts):
    for script in expected_scripts:
        table = _HOMOGLYPHS.get(script)
        if table:
            return "".join(table.get(c, c) for c in text)
    return text


def filter_regions(regions: List, language: str) -> List:
    """Keep only regions with a letter of the language's script; "auto" drops just the letterless ones."""
    lang = (language or "auto").split("-")[0].lower()
    expected = _LANG_SCRIPTS.get(lang)

    kept = []
    dropped = []
    for region in regions:
        text = region.text or ""
        scripts = {_script(c) for c in text if c.isalpha()}
        if not scripts:
            dropped.append(text)
            continue
        if expected:
            if not (scripts & expected):
                dropped.append(text)
                continue
            # Only fix regions already containing the expected script, so fully foreign blobs stay dropped.
            fixed = _fix_homoglyphs(text, expected)
            if fixed != text:
                logger.debug(f"OCR homoglyph fix: {text!r} -> {fixed!r}")
                region.text = fixed
        kept.append(region)

    if dropped:
        preview = ", ".join(repr(t[:40]) for t in dropped[:5])
        logger.info(
            f"OCR filter dropped {len(dropped)}/{len(regions)} regions "
            f"(lang={lang}): {preview}"
        )
    return kept
