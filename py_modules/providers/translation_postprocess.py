# Cleans up MT output so labels keep the casing and line layout of the on-screen text, and splits
# controller glyphs and short option lists off before translation so they cache and translate as units.

import re
from typing import List, Tuple

_BLANK_RUN = re.compile(r"\n(?:[ \t]*\n)+")
_TRAILING_SPACES = re.compile(r"[ \t]+\n")

# Gamepad and keyboard prompts that OCR reads as a leading letter before the label
_GLYPH = re.compile(r"^(LB|RB|LT|RT|ZL|ZR|L[123]|R[123]|[ABXYEFTLR])[ \t]+(?=\S)")

# Single letters that are real words in these source languages stay untouched there
_GLYPH_WORD_LANGS = {
    "A": {"en", "es", "it", "pt", "fr", "ro", "ca", "hu", "hr", "sk", "cs", "pl", "sr", "sl", "ru", "uk", "bg"},
    "E": {"it", "pt", "es"},
    "Y": {"es", "fr"},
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


def _match_case(source: str, translation: str) -> str:
    cased = [c for c in source if c.isupper() or c.islower()]
    if not cased:
        return translation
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
    if not out:
        return translation
    return _match_case(source or "", out)


def split_glyph(text: str, language: str) -> Tuple[str, str]:
    """Splits a leading button prompt off the label; ("", text) when there is none or the letter is a word in the language."""
    m = _GLYPH.match(text or "")
    if not m:
        return "", text
    token = m.group(1)
    lang = _lang_code(language)
    if token in _GLYPH_WORD_LANGS and (lang == "auto" or lang in _GLYPH_WORD_LANGS[token]):
        return "", text
    rest = text[m.end():]
    if sum(1 for c in rest if c.isalpha()) < 2:
        return "", text
    return token, rest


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
    if all(_is_label_line(l) for l in lines):
        return lines
    return []


def split_units(text: str, language: str) -> Tuple[str, List[str]]:
    """(glyph, units) for one OCR region: the strings that get cached and translated on their own."""
    glyph, core = split_glyph(text, language)
    units = split_option_list(core) or [core]
    return glyph, units


def assemble(glyph: str, units: List[str], translations: List[str]) -> str:
    """Puts translated units back into one label, each with the casing and layout of its own source line."""
    parts = [finalize(u, t) for u, t in zip(units, translations)]
    out = "\n".join(parts)
    return f"{glyph} {out}" if glyph else out
