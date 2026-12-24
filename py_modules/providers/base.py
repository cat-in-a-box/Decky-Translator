# providers/base.py
# Abstract base classes for OCR and Translation providers

import logging
import os
import select
from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from typing import List, Dict, Tuple, Optional
from enum import Enum
from urllib.parse import quote

import requests

logger = logging.getLogger(__name__)


class NetworkError(Exception):
    """Raised when a network connection error occurs."""
    pass


class ApiKeyError(Exception):
    """Raised when the API key is invalid or missing."""
    pass


class RateLimitError(Exception):
    """Raised when API rate limit is exceeded."""
    pass


class ModelGoneError(Exception):
    """Raised when the chosen online model was shut down."""
    pass


class EngineHungError(Exception):
    """Raised when a local engine does not answer in time."""

    def __init__(self, engine: str):
        super().__init__(f"{engine} stopped responding")


# Far above any normal load or read, so a slow engine is not taken for a hung one.
WORKER_ANSWER_LIMIT_S = 30


def read_worker_answer(proc, engine: str) -> bytes:
    """Kills the worker and raises EngineHungError when no answer comes in time."""
    ready, _, _ = select.select([proc.stdout], [], [], WORKER_ANSWER_LIMIT_S)
    if not ready:
        proc.kill()
        raise EngineHungError(engine)
    return proc.stdout.readline()


def lower_priority(proc) -> None:
    """Leaves the processor to the game first. Only a new process gets the normal priority back."""
    try:
        os.sched_setscheduler(proc.pid, os.SCHED_IDLE, os.sched_param(0))
    except OSError as e:
        logger.warning(f"Could not lower the priority of a worker: {e}")


# One shared session keeps the TLS connection open, because live mode calls Google several times a second.
_google_session = requests.Session()


def google_key_header(api_key: str) -> dict:
    # A stray character from a bad paste would break the header, quoted it just makes the key invalid.
    return {"x-goog-api-key": quote(api_key)}


def google_post(url: str, payload: dict, api_key: str):
    headers = google_key_header(api_key)
    try:
        return _google_session.post(url, json=payload, headers=headers, timeout=(4.0, 10.0))
    except requests.exceptions.ConnectionError as e:
        if isinstance(e, requests.exceptions.Timeout):
            raise
        # The server may have closed the idle connection, so a second try opens a new one.
        return _google_session.post(url, json=payload, headers=headers, timeout=(4.0, 10.0))


def classify_google_error(status_code: int, body: str) -> str:
    """Logging for a non-200 Google API response."""
    body = body or ""
    if 'API_KEY_INVALID' in body or 'API key not valid' in body:
        return "Invalid API key"
    if 'SERVICE_DISABLED' in body or 'has not been used' in body or 'it is disabled' in body:
        return "API not enabled in Cloud project"
    if 'BILLING_DISABLED' in body or 'billing' in body:
        return "Billing not enabled"
    if status_code == 401:
        return "Invalid API key"
    if status_code == 403:
        return "Access blocked (key restriction)"
    if status_code == 429:
        return "Rate limited"
    return f"API error ({status_code})"


class ProviderType(Enum):
    """Enum for available provider types."""
    GOOGLE = "google"           # Google Cloud (requires API key)
    OCR_SPACE = "ocrspace"      # OCR.space (free, no key needed)
    FREE_GOOGLE = "freegoogle"  # Free Google Translate via deep-translator
    RAPIDOCR = "rapidocr"       # Local RapidOCR via ONNX Runtime (no internet required)
    GEMINI_VISION = "gemini_vision"  # Gemini Vision (OCR + translation in one step)
    CT2 = "ct2"                 # CTranslate2 translation
    CHROME_SCREEN_AI = "chromescreenai"  # Chrome Screen AI


@dataclass
class TextRegion:
    """Represents a detected text region from OCR."""
    text: str
    rect: Dict[str, int]  # left, top, right, bottom
    confidence: float = 0.0
    is_dialog: bool = False
    bg_color: Optional[List[int]] = None  # [R, G, B] average background color
    translated_text: Optional[str] = None  # Pre-translated text
    line_count: Optional[int] = None  # Screen lines the text took, when the provider knows
    line_height: Optional[int] = None  # Height of its letters in image px, when the provider knows
    angle: Optional[float] = None  # Degrees clockwise the text is turned around the centre of rect
    upright_height: Optional[int] = None  # Height of the upright box around a tilted line
    block: Optional[int] = None  # The provider's own text block: lines with the same number belong together
    before: Optional[Dict] = None  # What the game draws left of the text: free px up to it, and its own text when it was read
    after: Optional[Dict] = None
    inks: Optional[List] = None  # The row as [text, rrggbb] parts, one for each colour it is written in
    letters: Optional[List] = None  # Where its letters stand inside rect: left, top, right, foot and how much they cover

    def to_dict(self) -> Dict:
        """Convert to dictionary for JSON serialization."""
        d = {
            "text": self.text,
            "rect": self.rect,
            "confidence": self.confidence,
            "isDialog": self.is_dialog
        }
        if self.bg_color is not None:
            d["bgColor"] = self.bg_color
        if self.translated_text is not None:
            d["translatedText"] = self.translated_text
        if self.line_count is not None:
            d["lineCount"] = self.line_count
        if self.line_height is not None:
            d["lineHeight"] = self.line_height
        if self.angle is not None:
            d["angle"] = self.angle
        if self.upright_height is not None:
            d["uprightHeight"] = self.upright_height
        if self.block is not None:
            d["block"] = self.block
        if self.before is not None:
            d["before"] = self.before
        if self.after is not None:
            d["after"] = self.after
        if self.inks:
            d["inks"] = self.inks
        if self.letters:
            d["letters"] = self.letters
        return d


class OCRProvider(ABC):
    """Abstract base class for OCR providers."""

    @property
    @abstractmethod
    def name(self) -> str:
        """Return the provider name."""
        pass

    @property
    @abstractmethod
    def provider_type(self) -> ProviderType:
        """Return the provider type enum."""
        pass

    @abstractmethod
    async def recognize(self, image_data: bytes, language: str = "auto") -> List[TextRegion]:
        """
        Perform OCR on image data and return text regions.

        Args:
            image_data: Raw image bytes (PNG/JPEG)
            language: Language code or "auto" for auto-detection

        Returns:
            List of TextRegion objects with detected text and positions
        """
        pass

    @abstractmethod
    def is_available(self, language: str = "auto") -> bool:
        """
        Check if OCR is available for the given language.

        Args:
            language: Language code to check

        Returns:
            True if the provider can handle this language
        """
        pass

    @abstractmethod
    def get_supported_languages(self) -> List[str]:
        """
        Return list of supported language codes.

        Returns:
            List of ISO 639-1 language codes
        """
        pass


class TranslationProvider(ABC):
    """Abstract base class for translation providers."""

    @property
    @abstractmethod
    def name(self) -> str:
        """Return the provider name."""
        pass

    @property
    @abstractmethod
    def provider_type(self) -> ProviderType:
        """Return the provider type enum."""
        pass

    @abstractmethod
    async def translate(self, text: str, source_lang: str, target_lang: str) -> str:
        """
        Translate text from source to target language.

        Args:
            text: Text to translate
            source_lang: Source language code (or "auto" for detection)
            target_lang: Target language code

        Returns:
            Translated text
        """
        pass

    @abstractmethod
    async def translate_batch(self, texts: List[str], source_lang: str, target_lang: str) -> List[str]:
        """
        Translate multiple texts efficiently.

        Args:
            texts: List of texts to translate
            source_lang: Source language code
            target_lang: Target language code

        Returns:
            List of translated texts
        """
        pass

    @abstractmethod
    def is_available(self, source_lang: str, target_lang: str) -> bool:
        """
        Check if translation is available for the language pair.

        Args:
            source_lang: Source language code
            target_lang: Target language code

        Returns:
            True if the provider can handle this language pair
        """
        pass

    @abstractmethod
    def get_supported_languages(self) -> List[str]:
        """
        Return list of supported language codes.

        Returns:
            List of language codes
        """
        pass
