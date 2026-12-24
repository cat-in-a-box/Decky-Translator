# providers/ct2_translate.py
# CTranslate2 + Sugoi + NLLB-200 translation provider

import json
import logging
import os
import re
import subprocess
import threading
import unicodedata
from typing import List, Optional

from .base import TranslationProvider, ProviderType, EngineHungError, lower_priority
from .nllb_downloader import NLLB_LANG_MAP, NLLBDownloader
from .language_detection import CJK_FAMILIES, dominant_family, flores_families, letter_families
from .sugoi_glossary import SUGOI_TERMS as _SUGOI_TERMS
from . import python_runtime

logger = logging.getLogger(__name__)

WORKER_TIMEOUT = 120
WORKER_STARTUP_TIMEOUT = 30

# UI strings NLLB sometimes mistranslates things ("STEAM MENU" -> "СТОМ МЕНУ")
_SKIP_TRANSLATE_TOKENS = {
    "steam menu", "quick menu", "quick access", "main menu",
    "b back", "a select", "a confirm", "x confirm", "y menu",
    "escape back",
    # Controller letters / shortcuts
    "a", "b", "x", "y",
    "l1", "l2", "l3", "l4", "l5",
    "r1", "r2", "r3", "r4", "r5",
    "lb", "rb", "lt", "rt",
}

_SHORT_TEXT_CHAR_LIMIT = 20

# NLLB was trained on single sentences and the decoder is O(n^2) in length,
# so splitting long inputs is a real speed win. In-batch dedup covers the
# extra fragments.
_SPLIT_SENTENCES_CHAR_LIMIT = 60

# End punctuation + whitespace (ASCII and CJK). Candidates shorter than
# 5 chars are rejected so "Mr." and "e.g." don't get split.
_SENTENCE_END_RE = re.compile(r"[.!?。！？]+[\s　]+")

# Comma/semicolon fallback for long prose without periods. Only runs when
# a sentence is still above _CLAUSE_SPLIT_MIN_CHARS after the first pass.
_CLAUSE_BREAK_RE = re.compile(r"[,;、，；][\s　]+")
_CLAUSE_SPLIT_MIN_CHARS = 80

_JA_SENTENCE_END_RE = re.compile(r"[。！？]+(?![」』）)])")

_SENTENCE_ENDERS = set(".!?。！？।…")
_TRAILING_ENDERS = ".!?。！？।…"

_BULLET_RE = re.compile(r"^(?:[-*•·▪●‣◦›»]|\d{1,3}[.)])(?:\s|$)")

_FAMILY_LANGS = {}
for _code, _nllb in NLLB_LANG_MAP.items():
    for _fam in flores_families(_nllb):
        _FAMILY_LANGS.setdefault(_fam, set()).add(_code)

_LID_MIN_LETTERS = 12
_PLUGIN_TO_LID = {"zh-CN": "zh", "zh-TW": "zh", "no": "nb"}


_ZERO_WIDTH_CHARS = "\u200b\u200c\u200d\u200e\u200f\ufeff"

_PUNCT_FOLD = {
    "‘": "'", "’": "'", "‛": "'", "′": "'",
    "“": '"', "”": '"', "„": '"', "‟": '"', "″": '"',
    "–": "-", "—": "-", "‒": "-", "−": "-",
    " ": " ", "　": " ",
}
_NORMALIZE_TABLE = str.maketrans(
    {**_PUNCT_FOLD, "\r": "\n", **{c: None for c in _ZERO_WIDTH_CHARS}}
)


def _normalize_unicode(src: str) -> str:
    return unicodedata.normalize("NFKC", src).translate(_NORMALIZE_TABLE)


def _is_only_punct_or_digits(s: str) -> bool:
    return all(c.isdigit() or c.isspace() or c in ".,;:!?-_()[]{}'\"" for c in s)


def _is_number_heavy(s: str) -> bool:
    """Mostly digits, at most 2 letters: "5 HP", "102", "3/10", etc"""
    alpha = sum(1 for c in s if c.isalpha())
    digit = sum(1 for c in s if c.isdigit())
    return digit > 0 and alpha <= 2


def _should_skip_translation(src: str) -> bool:
    stripped = src.strip()
    if not stripped:
        return True
    if len(stripped) > _SHORT_TEXT_CHAR_LIMIT:
        return False
    if stripped.lower() in _SKIP_TRANSLATE_TOKENS:
        return True
    if _is_only_punct_or_digits(stripped):
        return True
    if _is_number_heavy(stripped):
        return True
    return False


def _normalize_caps(src: str):
    """Lowercase short ALL-CAPS strings; NLLB handles cased text better.
    Caller re-uppercases the output."""
    stripped = src.strip()
    upper = sum(1 for c in stripped if c.isupper())
    cased = upper + sum(1 for c in stripped if c.islower())
    # Kana and kanji have no case, so a Japanese line with a few Latin abbreviations is not an all-caps line.
    uncased = sum(1 for c in stripped if c.isalpha() and not c.isupper() and not c.islower())
    if cased >= 4 and cased > uncased and upper / cased >= 0.9:
        return stripped.lower(), True
    return src, False


def _sentence_case(s: str) -> str:
    for i, c in enumerate(s):
        if c.isalpha():
            return s[:i] + c.upper() + s[i + 1:]
    return s


def _append_terminal_punct(frag: str):
    """NLLB invents continuations for unterminated input - so close every fragment"""
    stripped = frag.rstrip()
    if not stripped or stripped[-1] in _SENTENCE_ENDERS:
        return stripped, False
    if not stripped[-1].isalnum():
        return stripped, False
    fam = dominant_family(stripped)
    if fam in CJK_FAMILIES:
        if len(stripped) <= 8:
            return stripped, False
        return stripped + "。", True
    if len(stripped.split()) <= 3:
        return stripped, False
    if fam == "Devanagari":
        return stripped + "।", True
    return stripped + ".", True


_CJK_CONTINUATION_CHARS = "、，をがはにでとのへも"


def _cjk_letter_share(s: str) -> float:
    fams = letter_families(s)
    total = sum(fams.values())
    if not total:
        return 0.0
    return sum(n for f, n in fams.items() if f in CJK_FAMILIES) / total


_JA_OPEN_QUOTES = "「『"
_JA_CLOSE_QUOTES = "」』"

_NAME_BOX_RE = re.compile(r"^【[^】]{1,12}】")

_JP_RUN_RE = re.compile(r"[぀-ヿ一-鿿々〆ー]+")
_MIXED_MAX_LEN = 40


def _split_mixed_segments(body: str):
    s = body.strip()
    if not s or len(s) > _MIXED_MAX_LEN:
        return None
    if any(c in "。！？…?!" for c in s):
        return None
    all_runs = list(_JP_RUN_RE.finditer(s))
    runs = [m for m in all_runs if len(m.group(0)) >= 2]
    if not runs:
        return None
    # A lone kana between Latin tokens is a particle that glues them into one sentence, so the line must go to the model whole.
    if len(runs) != len(all_runs):
        return None
    jp_letters = sum(len(m.group(0)) for m in runs)
    latin_letters = sum(1 for c in s if c.isalpha() and ord(c) < 0x3000)
    if latin_letters:
        if latin_letters < jp_letters:
            return None
    else:
        if not any(c.isdigit() for c in s):
            return None
        if len(runs) != 1 and not all(m.group(0) in _SUGOI_TERMS for m in runs):
            return None
    segments = []
    pos = 0
    for m in runs:
        if m.start() > pos:
            segments.append({"kind": "lit", "text": s[pos:m.start()]})
        segments.append({"kind": "jp", "text": m.group(0)})
        pos = m.end()
    if pos < len(s):
        segments.append({"kind": "lit", "text": s[pos:]})
    return segments


def _has_jp_run(s: str) -> bool:
    return any(len(m.group(0)) >= 2 for m in _JP_RUN_RE.finditer(s))


def _norm_for_dup(s: str) -> str:
    return re.sub(r"[^a-z0-9]", "", s.casefold())


def _assemble_mixed(pieces) -> str:
    out = ""
    for i, (tr, text) in enumerate(pieces):
        if not text:
            continue
        if tr:
            n = _norm_for_dup(text)
            dup = False
            for j in (i - 1, i + 1):
                if 0 <= j < len(pieces) and not pieces[j][0]:
                    ln = _norm_for_dup(pieces[j][1])
                    if n and ln and (n == ln or (len(n) >= 4 and len(ln) >= 4
                            and (n in ln or ln in n)
                            and min(len(n), len(ln)) / max(len(n), len(ln)) >= 0.6)):
                        dup = True
                        break
            if dup:
                continue
            if out and not out[-1].isspace():
                out += " "
            out += text
        else:
            if out and not out[-1].isspace() and text[0].isalnum():
                out += " "
            out += text
    return out.strip()


_DECOR_EDGE_CHARS = "♪♫♡♥❤☆★◆◇●■□▲►※＊・～〜"


def _peel_decorations(s: str):
    start, end = 0, len(s)
    while start < end and s[start] in _DECOR_EDGE_CHARS:
        start += 1
    while end > start and s[end - 1] in _DECOR_EDGE_CHARS:
        end -= 1
    return s[start:end].strip(), s[:start], s[end:]


def _unwrap_ja_quotes(body: str):
    """Strip a wrapping 「」 pair like the official sugoi server"""
    s = body.strip()
    if len(s) >= 3 and s[0] in _JA_OPEN_QUOTES and s[-1] in _JA_CLOSE_QUOTES:
        inner = s[1:-1].strip()
        if inner and not any(c in _JA_OPEN_QUOTES + _JA_CLOSE_QUOTES for c in inner):
            return inner, True
    return body, False


def _soft_wrap_joiner(prev: str, line: str, cjk_eager: bool = False):
    """Joiner if `line` continues `prev`, else None."""
    if prev[-1] in _SENTENCE_ENDERS or prev.endswith(":"):
        return None
    if _BULLET_RE.match(line):
        return None
    if prev.endswith("-"):
        return ""
    first = line[0]
    if first.isalpha() and first.islower():
        return " "
    if prev.endswith(","):
        return " "
    # Wrapped label/title ending on a single capitalized word
    if (first.isalpha() and first.isupper()
            and prev[-1].isalpha() and prev[-1].islower()
            and len(line.split()) == 1):
        return " "
    if cjk_eager:
        if line[0] in "「『【（":
            return None
        if _cjk_letter_share(prev) >= 0.5 and _cjk_letter_share(line) >= 0.5:
            if prev[-1] in _CJK_CONTINUATION_CHARS:
                return ""
            if len(prev) >= 12:
                return ""
        return None
    pf = dominant_family(prev)
    if pf in CJK_FAMILIES and dominant_family(line) in CJK_FAMILIES and len(prev) >= 20:
        return ""
    return None


def _split_lines(text: str, cjk_eager: bool = False) -> List[str]:
    lines = [l.strip() for l in text.split("\n")]
    lines = [l for l in lines if l]
    if len(lines) <= 1:
        return lines
    merged = [lines[0]]
    for line in lines[1:]:
        prev = merged[-1]
        joiner = _soft_wrap_joiner(prev, line, cjk_eager)
        if joiner is None:
            merged.append(line)
        elif joiner == "" and prev.endswith("-"):
            merged[-1] = prev[:-1] + line
        else:
            merged[-1] = prev + joiner + line
    return merged


def _lid_eligible(text: str) -> bool:
    letters = sum(1 for c in text if c.isalpha())
    if letters < _LID_MIN_LETTERS:
        return False
    if dominant_family(text) not in CJK_FAMILIES and len(text.split()) < 2:
        return False
    return True


def _route_line(text: str, src_code: str, tgt_code: str):
    src_fams = flores_families(NLLB_LANG_MAP.get(src_code, ""))
    tgt_fams = flores_families(NLLB_LANG_MAP.get(tgt_code, ""))
    fam = dominant_family(text)
    if fam is None:
        return "translate", src_code
    if fam in src_fams:
        # Latin source can't be told from English (or a Latin target)
        if fam == "Latin" and _lid_eligible(text):
            cands = list(dict.fromkeys(
                [src_code, "en"] + ([tgt_code] if fam in tgt_fams else [])
            ))
            if len(cands) >= 2:
                on = {c: ("translate", c) for c in cands}
                if tgt_code in on and tgt_code != src_code:
                    on[tgt_code] = ("passthrough", None)
                return "lid", {"cands": cands, "on": on,
                               "default": ("translate", src_code)}
        return "translate", src_code
    if fam in tgt_fams:
        # Already target language
        if fam == "Latin" and tgt_code != "en" and _lid_eligible(text):
            return "lid", {"cands": [tgt_code, "en"],
                           "on": {"en": ("translate", "en"),
                                  tgt_code: ("passthrough", None)},
                           "default": ("passthrough", None)}
        return "passthrough", None
    # Latin text on a non-Latin source/target pair is almost always English
    # (Steam UI, changelogs)
    if fam == "Latin":
        return "translate", "en"
    langs = sorted(_FAMILY_LANGS.get(fam, ()))
    if len(langs) == 1:
        return "translate", langs[0]
    if langs and _lid_eligible(text):
        return "lid", {"cands": langs,
                       "on": {c: ("translate", c) for c in langs},
                       "default": ("translate", src_code)}
    return "translate", src_code


def _route_line_sugoi(text: str):
    fam = dominant_family(text)
    if fam is None or fam in flores_families("jpn_Jpan"):
        return "translate", "ja"
    return "passthrough", None


def _build_frags(body: str, was_caps: bool, split_all: bool = False) -> List[dict]:
    fragments = [body]
    if split_all:
        split = _split_sentences_ja(body)
        if len(split) > 1:
            fragments = split
    elif len(body) >= _SPLIT_SENTENCES_CHAR_LIMIT:
        split = _split_sentences(body)
        if len(split) > 1:
            fragments = split
    frags = []
    for f in fragments:
        if was_caps:
            f = _sentence_case(f)
        prefix = suffix = ""
        if split_all:
            peeled, prefix, suffix = _peel_decorations(f)
            if peeled:
                f = peeled
            else:
                prefix = suffix = ""
            f = f.rstrip("、，")
        f, punct_added = _append_terminal_punct(f)
        strip_period = (split_all and not punct_added
                        and bool(f) and f[-1] not in _SENTENCE_ENDERS)
        frags.append({"text": f, "caps": was_caps,
                      "punct": punct_added, "strip_period": strip_period,
                      "prefix": prefix, "suffix": suffix,
                      "idx": None})
    return frags


def _split_sentences_ja(text: str) -> List[str]:
    text = text.strip()
    if not text:
        return []
    sentences = []
    start = 0
    for match in _JA_SENTENCE_END_RE.finditer(text):
        end = match.end()
        candidate = text[start:end].strip()
        if len(candidate) < 4:
            continue
        sentences.append(candidate)
        start = end
    if start < len(text):
        tail = text[start:].strip()
        if tail:
            sentences.append(tail)
    return sentences


def _split_sentences(text: str) -> List[str]:
    text = text.strip()
    if not text:
        return []
    sentences = []
    start = 0
    for match in _SENTENCE_END_RE.finditer(text):
        end = match.end()
        candidate = text[start:end].rstrip()
        # Drop tiny pieces so "Mr." and "e.g." don't split.
        if len(candidate) < 5:
            continue
        sentences.append(candidate)
        start = end
    if start < len(text):
        tail = text[start:].rstrip()
        if tail:
            sentences.append(tail)

    # Long fragments get a second pass on commas/semicolons.
    result = []
    for s in sentences:
        if len(s) >= _CLAUSE_SPLIT_MIN_CHARS:
            clauses = _split_on_clauses(s)
            if len(clauses) > 1:
                result.extend(clauses)
                continue
        result.append(s)
    return result


def _split_on_clauses(text: str) -> List[str]:
    clauses = []
    start = 0
    for match in _CLAUSE_BREAK_RE.finditer(text):
        end = match.end()
        candidate = text[start:end].rstrip().rstrip(",;、，；")
        if len(candidate) < 5:
            continue
        clauses.append(candidate)
        start = end
    if start < len(text):
        tail = text[start:].rstrip()
        if tail:
            clauses.append(tail)
    return clauses


class CT2TranslateProvider(TranslationProvider):
    """
    Offline translation using CTranslate2 int8 models (NLLB-200 or Sugoi V4).
    Runs a persistent subprocess worker to avoid reloading models per request.
    """

    SUPPORTED_LANGUAGES = list(NLLB_LANG_MAP.keys())

    def __init__(self, model_manager: NLLBDownloader, sugoi_manager=None, plugin_dir: str = ""):
        self._model_manager = model_manager
        self._sugoi_manager = sugoi_manager
        self._model_type = "nllb"
        self._plugin_dir = plugin_dir or os.environ.get(
            "DECKY_PLUGIN_DIR",
            "/home/deck/homebrew/plugins/decky-translator"
        )
        self._worker_process = None
        self._worker_lock = threading.Lock()
        self._loaded_model_dir = None
        self._python_path = None
        self._persistent_mode = False
        self._low_priority = False
        self._worker_persistent = False

        bin_worker = os.path.join(
            self._plugin_dir, "bin", "py_modules", "providers", "ct2_translate_worker.py"
        )
        root_worker = os.path.join(
            self._plugin_dir, "py_modules", "providers", "ct2_translate_worker.py"
        )
        self._worker_script = bin_worker if os.path.exists(bin_worker) else root_worker

        bin_py_modules = os.path.join(self._plugin_dir, "bin", "py_modules")
        root_py_modules = os.path.join(self._plugin_dir, "py_modules")
        py_paths = [p for p in [bin_py_modules, root_py_modules] if os.path.exists(p)]
        self._py_modules_path = os.pathsep.join(py_paths) if py_paths else root_py_modules

    def _find_python_interpreter(self) -> Optional[str]:
        if self._python_path:
            return self._python_path
        self._python_path = python_runtime.find_python(self._plugin_dir)
        return self._python_path

    def _ensure_worker(self) -> bool:
        with self._worker_lock:
            if self._worker_process and self._worker_process.poll() is None:
                return True

            python_path = self._find_python_interpreter()
            if not python_path:
                logger.error("CT2 translation: No Python interpreter found")
                return False

            env = os.environ.copy()
            env['PYTHONPATH'] = self._py_modules_path
            env['PYTHONNOUSERSITE'] = '1'
            env['PYTHONDONTWRITEBYTECODE'] = '1'
            env['OMP_NUM_THREADS'] = '4'
            env['MKL_NUM_THREADS'] = '4'
            if self._persistent_mode:
                env['CT2_PERSISTENT'] = '1'

            try:
                self._worker_process = subprocess.Popen(
                    [python_path, '-S', self._worker_script],
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.DEVNULL,
                    env=env,
                    bufsize=0,
                )
                if self._low_priority:
                    lower_priority(self._worker_process)
                self._loaded_model_dir = None
                self._worker_persistent = 'CT2_PERSISTENT' in env
                logger.info("CT2 translation worker started")
                return True
            except Exception as e:
                logger.error(f"Failed to start CT2 translation worker: {e}")
                self._worker_process = None
                return False

    def _send_command(self, cmd: dict, timeout: float = WORKER_TIMEOUT, on_ready=None) -> dict:
        with self._worker_lock:
            if not self._worker_process or self._worker_process.poll() is not None:
                return {"ok": False, "error": "Worker not running"}

            try:
                line = json.dumps(cmd) + "\n"
                self._worker_process.stdin.write(line.encode('utf-8'))
                self._worker_process.stdin.flush()

                import select
                while True:
                    ready, _, _ = select.select(
                        [self._worker_process.stdout], [], [], timeout
                    )
                    if not ready:
                        # Its late answer would be taken for the answer to the next text.
                        self._kill_worker_unlocked()
                        return {"ok": False, "error": "Worker timed out"}

                    response_line = self._worker_process.stdout.readline()
                    if not response_line:
                        return {"ok": False, "error": "Worker closed unexpectedly"}

                    answer = json.loads(response_line.decode('utf-8'))
                    if "ready" not in answer:
                        return answer
                    if on_ready:
                        on_ready(answer)
            except BrokenPipeError:
                self._worker_process = None
                self._loaded_model_dir = None
                return {"ok": False, "error": "Worker crashed"}
            except Exception as e:
                return {"ok": False, "error": str(e)}

    def _active_manager(self):
        if self._model_type == "sugoi" and self._sugoi_manager:
            return self._sugoi_manager
        return self._model_manager

    def set_model_type(self, model_type: str) -> None:
        model_type = "sugoi" if model_type == "sugoi" else "nllb"
        if model_type == self._model_type:
            return
        self._model_type = model_type
        logger.info(f"CT2 model: {model_type}")
        self.unload_current_model()

    def _load_model(self) -> dict:
        """Load the active model in the worker. Skips if already loaded."""
        model_dir = self._active_manager().get_model_dir()
        if self._loaded_model_dir == model_dir:
            return {"ok": True}

        result = self._send_command({
            "cmd": "load", "model_dir": model_dir, "model_type": self._model_type,
        })
        if result.get("ok"):
            self._loaded_model_dir = model_dir
        else:
            self._loaded_model_dir = None
        return result

    @property
    def name(self) -> str:
        return "Offline (Sugoi)" if self._model_type == "sugoi" else "Offline (NLLB)"

    @property
    def provider_type(self) -> ProviderType:
        return ProviderType.CT2

    def is_available(self, source_lang: str = "auto", target_lang: str = "en") -> bool:
        if source_lang == "auto":
            return False
        if self._model_type == "sugoi" and (source_lang != "ja" or target_lang != "en"):
            return False
        return self._active_manager().is_model_downloaded()

    def get_supported_languages(self) -> List[str]:
        if self._model_type == "sugoi":
            return ["ja", "en"]
        return self.SUPPORTED_LANGUAGES.copy()

    async def translate(self, text: str, source_lang: str, target_lang: str) -> str:
        results = await self.translate_batch([text], source_lang, target_lang)
        return results[0] if results else text

    async def translate_batch(
        self, texts: List[str], source_lang: str, target_lang: str, on_ready=None
    ) -> List[str]:
        """on_ready(text, translation) is called from another thread for each text that is finished before the others."""
        import asyncio
        return await asyncio.to_thread(
            self._translate_batch_sync, texts, source_lang, target_lang, on_ready
        )

    def _translate_batch_sync(
        self, texts: List[str], source_lang: str, target_lang: str, on_ready=None
    ) -> List[str]:
        if not texts:
            return []

        if source_lang == "auto":
            logger.error("CT2 translation does not support auto-detect")
            return texts

        if self._model_type == "sugoi" and (source_lang != "ja" or target_lang != "en"):
            logger.error(f"Sugoi model only supports ja->en, got {source_lang}->{target_lang}")
            return texts

        src_nllb = NLLB_LANG_MAP.get(source_lang)
        tgt_nllb = NLLB_LANG_MAP.get(target_lang)
        if not src_nllb or not tgt_nllb:
            logger.error(f"Unsupported language: {source_lang} or {target_lang}")
            return texts

        if not self._active_manager().is_model_downloaded():
            from .base import NetworkError
            raise NetworkError(
                ("Sugoi" if self._model_type == "sugoi" else "NLLB") + " model not downloaded"
            )

        # The source text given back would pass for a translation.
        no_answer = EngineHungError("Sugoi" if self._model_type == "sugoi" else "NLLB")
        if not self._ensure_worker():
            logger.error("Could not start CT2 translation worker")
            raise no_answer

        load_result = self._load_model()
        if not load_result.get("ok"):
            error = load_result.get("error", "Unknown error")
            logger.error(f"Failed to load {self._model_type} model: {error}")
            self._kill_worker()
            if not self._ensure_worker():
                raise no_answer
            load_result = self._load_model()
            if not load_result.get("ok"):
                raise no_answer

        slots = []
        lines_meta = []
        def _skippable(s: str) -> bool:
            if not _should_skip_translation(s):
                return False
            return not (self._model_type == "sugoi" and _has_jp_run(s))

        for t in texts:
            normalized = _normalize_unicode(t)
            if _skippable(normalized):
                slots.append({"source": t, "kind": "skip", "start": 0, "end": 0})
                continue

            start = len(lines_meta)
            for li, line in enumerate(_split_lines(normalized, cjk_eager=self._model_type == "sugoi")):
                sep = "" if li == 0 else "\n"
                if _skippable(line):
                    lines_meta.append({"orig": line, "sep": sep,
                                       "kind": "skip", "frags": []})
                    continue
                body, was_caps = _normalize_caps(line)
                # Route on the lowercased body: LID misreads ALL-CAPS text
                quoted = False
                name = ""
                if self._model_type == "sugoi":
                    m = _NAME_BOX_RE.match(body)
                    if m and body[m.end():].strip():
                        name = m.group(0)
                        body = body[m.end():].strip()
                    body, quoted = _unwrap_ja_quotes(body)
                    fixed = _SUGOI_TERMS.get(body.strip())
                    if fixed is not None:
                        out = f'"{fixed}"' if quoted else fixed
                        lines_meta.append({"orig": line, "sep": sep,
                                           "kind": "glossary",
                                           "out": name + out,
                                           "frags": []})
                        continue
                    segments = None if quoted else _split_mixed_segments(body)
                    if segments is not None:
                        frags_all = []
                        for seg in segments:
                            if seg["kind"] != "jp":
                                continue
                            g = _SUGOI_TERMS.get(seg["text"])
                            if g is not None:
                                seg["kind"] = "gloss"
                                seg["text"] = g
                            else:
                                seg["kind"] = "frag"
                                seg["frags"] = _build_frags(seg["text"], False, split_all=True)
                                frags_all.extend(seg["frags"])
                        lines_meta.append({"orig": line, "sep": sep,
                                           "kind": "mixed", "name": name,
                                           "caps": was_caps,
                                           "segments": segments, "frags": frags_all,
                                           "tag": src_nllb})
                        continue
                    kind, route = _route_line_sugoi(body)
                else:
                    kind, route = _route_line(body, source_lang, target_lang)
                if kind == "passthrough":
                    lines_meta.append({"orig": line, "sep": sep,
                                       "kind": "passthrough", "frags": []})
                elif kind == "lid":
                    lines_meta.append({"orig": line, "sep": sep, "kind": "lid",
                                       "spec": route, "body": body,
                                       "caps": was_caps, "frags": []})
                else:
                    lines_meta.append({"orig": line, "sep": sep,
                                       "kind": "translate", "quote": quoted,
                                       "name": name,
                                       "frags": _build_frags(body, was_caps,
                                                             split_all=self._model_type == "sugoi"),
                                       "tag": NLLB_LANG_MAP.get(route) or src_nllb})
            slots.append({"source": t, "kind": "translate",
                          "start": start, "end": len(lines_meta)})

        pending = [lm for lm in lines_meta if lm["kind"] == "lid"]
        if pending:
            lid_maps = []
            lid_cands = []
            for lm in pending:
                m = {}
                for c in lm["spec"]["cands"]:
                    m.setdefault(_PLUGIN_TO_LID.get(c, c), c)
                lid_maps.append(m)
                lid_cands.append(sorted(m))
            resp = self._send_command({
                "cmd": "lid",
                "texts": [lm["body"] for lm in pending],
                "candidates": lid_cands,
            })
            langs = resp.get("langs") if resp.get("ok") else None
            for j, lm in enumerate(pending):
                detected = None
                if isinstance(langs, list) and j < len(langs) and langs[j]:
                    detected = lid_maps[j].get(langs[j])
                action = lm["spec"]["on"].get(detected) if detected else None
                if action is None:
                    action = lm["spec"]["default"]
                kind, code = action
                if detected:
                    logger.debug(f"  CT2 LID {detected} -> {action}: {lm['orig'][:80]}")
                if kind == "passthrough":
                    lm["kind"] = "passthrough"
                else:
                    lm["kind"] = "translate"
                    lm["tag"] = NLLB_LANG_MAP.get(code) or src_nllb
                    lm["frags"] = _build_frags(lm["body"], lm["caps"])

        # Dedupe identical fragments (repeated UI strings, names, HP/Lv labels)
        unique_fragments = []
        unique_tags = []
        dedupe_index = {}
        for lm in lines_meta:
            for fe in lm["frags"]:
                key = (fe["text"], lm["tag"])
                idx = dedupe_index.get(key)
                if idx is None:
                    idx = len(unique_fragments)
                    dedupe_index[key] = idx
                    unique_fragments.append(fe["text"])
                    unique_tags.append(lm["tag"])
                fe["idx"] = idx

        skipped = sum(1 for s in slots if s["kind"] == "skip")
        logger.debug(
            f"CT2 translate: {len(texts)} inputs, {len(lines_meta)} lines "
            f"({len(unique_fragments)} unique fragments, {skipped} regions skipped), "
            f"{src_nllb} -> {tgt_nllb}"
        )
        for lm in lines_meta:
            if lm["kind"] == "passthrough":
                logger.debug(f"  CT2 line passthrough: {lm['orig'][:80]}")
            elif lm["kind"] == "glossary":
                logger.debug(f"  CT2 glossary: {lm['orig'][:40]} -> {lm['out']}")
            elif lm["kind"] == "mixed":
                logger.debug(f"  CT2 mixed row ({len(lm['segments'])} segments): {lm['orig'][:60]}")
            elif lm["kind"] == "translate" and lm["tag"] != src_nllb:
                logger.debug(f"  CT2 line re-tagged {lm['tag']}: {lm['orig'][:80]}")

        def put_together(slot, unique_translations, fallback_flags):
            if slot["kind"] == "skip":
                return slot["source"]
            parts = []
            translated_lines = 0
            for lm in lines_meta[slot["start"]:slot["end"]]:
                if lm["kind"] == "glossary":
                    translated_lines += 1
                    parts.append(lm["sep"] + lm["out"])
                    continue
                if lm["kind"] == "mixed":
                    seg_pieces = []
                    failed = False
                    for seg in lm["segments"]:
                        if seg["kind"] == "lit":
                            text = seg["text"].upper() if lm["caps"] else seg["text"]
                            seg_pieces.append((False, text))
                        elif seg["kind"] == "gloss":
                            seg_pieces.append((True, seg["text"]))
                        else:
                            outs = []
                            for fe in seg["frags"]:
                                out = unique_translations[fe["idx"]]
                                if fallback_flags[fe["idx"]] or not out or not out.strip():
                                    failed = True
                                    break
                                if fe["punct"]:
                                    out = out.rstrip().rstrip(_TRAILING_ENDERS).rstrip()
                                elif fe.get("strip_period"):
                                    o = out.rstrip()
                                    if o.endswith(".") and not o.endswith(".."):
                                        out = o[:-1]
                                out = fe.get("prefix", "") + out + fe.get("suffix", "")
                                outs.append(out)
                            if failed:
                                break
                            seg_pieces.append((True, " ".join(o for o in outs if o)))
                    if failed:
                        parts.append(lm["sep"] + lm["orig"])
                    else:
                        translated_lines += 1
                        parts.append(lm["sep"] + lm.get("name", "") + _assemble_mixed(seg_pieces))
                    continue
                if lm["kind"] != "translate":
                    parts.append(lm["sep"] + lm["orig"])
                    continue
                pieces = []
                failed = False
                for fe in lm["frags"]:
                    out = unique_translations[fe["idx"]]
                    if fallback_flags[fe["idx"]] or not out or not out.strip():
                        failed = True
                        break
                    if fe["punct"]:
                        out = out.rstrip().rstrip(_TRAILING_ENDERS).rstrip()
                    elif fe.get("strip_period"):
                        o = out.rstrip()
                        if o.endswith(".") and not o.endswith(".."):
                            out = o[:-1]
                    if fe["caps"]:
                        out = out.upper()
                    out = fe.get("prefix", "") + out + fe.get("suffix", "")
                    pieces.append(out)
                # keep the whole line when rejected
                if failed:
                    parts.append(lm["sep"] + lm["orig"])
                else:
                    translated_lines += 1
                    joined = " ".join(p for p in pieces if p)
                    if lm.get("quote"):
                        joined = '"' + joined.strip("\"'“”「」") + '"'
                    parts.append(lm["sep"] + lm.get("name", "") + joined)
            # Nothing got translated
            if translated_lines == 0:
                return slot["source"]
            return "".join(parts)

        done, rejected = {}, {}
        waiting = [(slot, {fe["idx"] for lm in lines_meta[slot["start"]:slot["end"]] for fe in lm["frags"]}) for slot in slots]

        def on_part(part):
            # An error here would leave the rest of the answer in the pipe, and the next text would get it.
            try:
                done[part["ready"]], rejected[part["ready"]] = part["translation"], part["fallback"]
                for entry in [e for e in waiting if e[1] <= done.keys()]:
                    waiting.remove(entry)
                    on_ready(entry[0]["source"], put_together(entry[0], done, rejected))
            except Exception as e:
                logger.warning(f"A finished text could not be shown early: {e}")

        if unique_fragments:
            for i, f in enumerate(unique_fragments):
                logger.debug(
                    f"  CT2 input[{i}]: ({len(f)} chars, {unique_tags[i]}) {f[:200]}"
                )
            result = self._send_command({
                "cmd": "translate",
                "texts": unique_fragments,
                "src_langs": unique_tags,
                "tgt_lang": tgt_nllb,
                "progress": on_ready is not None,
            }, on_ready=on_part)
            if not result.get("ok"):
                logger.error(f"Translation failed: {result.get('error')}")
                raise no_answer

            unique_translations = result.get("translations")
            if not isinstance(unique_translations, list) or len(unique_translations) != len(unique_fragments):
                logger.error(
                    f"Worker returned malformed response: expected {len(unique_fragments)} "
                    f"translations, got {len(unique_translations) if isinstance(unique_translations, list) else type(unique_translations).__name__}"
                )
                raise no_answer
            fallback_flags = result.get("fallbacks")
            if not isinstance(fallback_flags, list) or len(fallback_flags) != len(unique_fragments):
                fallback_flags = [False] * len(unique_fragments)

            token_counts = result.get("token_counts") or []
            if token_counts:
                logger.debug(f"  CT2 token counts: {token_counts}")
            if result.get("confidences"):
                logger.debug(f"  CT2 per-token log-probs: {result['confidences']}")
            for i, tc in enumerate(token_counts):
                # Output pinned at the decoding cap means the tail was cut off
                if tc.get("output", 0) >= min(32 + 3 * tc.get("input", 0), 256):
                    logger.warning(
                        f"  CT2 possible truncation on fragment {i}: {unique_fragments[i][:80]}"
                    )
        else:
            unique_translations = []
            fallback_flags = []

        translations = [put_together(slot, unique_translations, fallback_flags) for slot in slots]

        for i, t in enumerate(translations):
            src_len = len(texts[i]) if i < len(texts) else 0
            logger.debug(
                f"  CT2 output[{i}]: ({len(t)} chars, input was {src_len}) {t[:200]}"
            )

        return translations

    def _kill_worker(self):
        with self._worker_lock:
            self._kill_worker_unlocked()

    def _kill_worker_unlocked(self):
        if self._worker_process:
            try:
                self._worker_process.kill()
                self._worker_process.wait(timeout=5)
            except Exception:
                pass
            self._worker_process = None
            self._loaded_model_dir = None

    def set_low_priority(self, enabled: bool) -> None:
        if enabled != self._low_priority:
            self._low_priority = enabled
            self.shutdown()

    def set_persistent_mode(self, enabled: bool) -> None:
        """Returns once the model is loaded or the worker is gone, so it belongs in a thread."""
        enabled = bool(enabled)
        if enabled != self._persistent_mode:
            logger.info(f"CT2 persistent mode: {enabled}")
            self._persistent_mode = enabled
            if not enabled:
                self.shutdown()
        if enabled:
            self._warmup_worker()

    def _warmup_worker(self) -> None:
        if not self._active_manager().is_model_downloaded():
            return
        # The worker only learns at its start that it has to stay.
        if self._is_worker_alive() and not self._worker_persistent:
            self._kill_worker()
        if self._ensure_worker():
            self._load_model()

    def _is_worker_alive(self) -> bool:
        proc = self._worker_process
        return proc is not None and proc.poll() is None

    def shutdown(self):
        with self._worker_lock:
            if self._worker_process and self._worker_process.poll() is None:
                try:
                    line = json.dumps({"cmd": "shutdown"}) + "\n"
                    self._worker_process.stdin.write(line.encode('utf-8'))
                    self._worker_process.stdin.flush()
                    self._worker_process.wait(timeout=5)
                except Exception:
                    try:
                        self._worker_process.kill()
                        self._worker_process.wait(timeout=5)
                    except Exception:
                        pass
                self._worker_process = None
                self._loaded_model_dir = None
                logger.info("CT2 translation worker shut down")

    def unload_current_model(self):
        if self._worker_process and self._worker_process.poll() is None:
            self._send_command({"cmd": "unload"})
            self._loaded_model_dir = None
