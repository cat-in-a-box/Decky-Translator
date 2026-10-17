# providers/free_translate.py
# Free translation using direct HTTP requests to Google Translate

import asyncio
import logging
import threading
import time
from typing import List, Optional
from concurrent.futures import ThreadPoolExecutor, as_completed

import requests

from .base import TranslationProvider, ProviderType, NetworkError, RateLimitError

logger = logging.getLogger(__name__)

BLOCKED_MESSAGE = "Google blocked free translation for your network.\nTry later or switch the provider in settings"


class FreeTranslateProvider(TranslationProvider):
    """Translation provider using free Google Translate (unofficial API)."""

    # Language code mapping
    LANGUAGE_MAP = {
        'auto': 'auto',
        'en': 'en',
        'ja': 'ja',
        'zh-CN': 'zh-CN',
        'zh-TW': 'zh-TW',
        'ko': 'ko',
        'de': 'de',
        'fr': 'fr',
        'es': 'es',
        'it': 'it',
        'pt': 'pt',
        'ru': 'ru',
        'ar': 'ar',
        'el': 'el',
        'fi': 'fi',
        'nl': 'nl',
        'no': 'no',
        'pl': 'pl',
        'tr': 'tr',
        'uk': 'uk',
        'hi': 'hi',
        'th': 'th',
        'vi': 'vi',
        'id': 'id',
        'ro': 'ro',
        'bg': 'bg',
        'hr': 'hr',
        'cs': 'cs',
        'hu': 'hu',
        'sv': 'sv',
        'da': 'da',
    }

    SUPPORTED_LANGUAGES = list(LANGUAGE_MAP.keys())

    # Google blocks per client string, so a network blocked on one usually still works on the other.
    BATCH_URL = "https://translate.googleapis.com/translate_a/t"
    BATCH_CLIENT = "dict-chrome-ex"
    SINGLE_URL = "https://translate.googleapis.com/translate_a/single"
    SINGLE_CLIENT = "gtx"

    # Shared so the status probe sends the same headers as real translations.
    USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'

    BATCH_CHUNK = 50
    PRIMARY_RETRY_SECONDS = 600
    BLOCK_COOLDOWN_SECONDS = 60

    def __init__(self):
        self._use_fallback = False
        self._fallback_since = 0.0
        self._blocked_until = 0.0
        logger.debug("FreeTranslateProvider initialized")

    @property
    def name(self) -> str:
        return "Free Google Translate"

    @property
    def provider_type(self) -> ProviderType:
        return ProviderType.FREE_GOOGLE

    def _map_language(self, language: str) -> str:
        """Map our language codes to Google Translate codes."""
        return self.LANGUAGE_MAP.get(language, language)

    def is_available(self, source_lang: str, target_lang: str) -> bool:
        """Check if translation is available for the language pair."""
        return (
            source_lang in self.SUPPORTED_LANGUAGES or source_lang == 'auto'
        ) and target_lang in self.SUPPORTED_LANGUAGES

    def get_supported_languages(self) -> List[str]:
        """Return list of supported language codes."""
        return self.SUPPORTED_LANGUAGES.copy()

    def _translate_chunk(self, texts: List[str], source_lang: str, target_lang: str,
                         session: requests.Session, timeout: float) -> List[Optional[str]]:
        """One request for a whole chunk. None marks an item that didn't come back usable."""
        response = session.post(
            self.BATCH_URL,
            params={'client': self.BATCH_CLIENT, 'sl': source_lang, 'tl': target_lang},
            data=[('q', t) for t in texts],
            timeout=timeout,
        )
        if response.status_code != 200:
            logger.warning(f"Batch translation request failed: {response.status_code}")
            if response.status_code in (429, 403):
                raise RateLimitError(f"Google Translate blocked the batch client ({response.status_code})")
            return [None] * len(texts)

        try:
            result = response.json()
        except ValueError:
            result = response.text
        if not isinstance(result, list) or len(result) != len(texts):
            logger.warning(f"Unexpected batch response for {len(texts)} texts: {str(result)[:200]}")
            return [None] * len(texts)

        out = []
        for item in result:
            # With sl=auto every entry is [text, detected language]
            if isinstance(item, list):
                item = item[0] if item else None
            out.append(item if isinstance(item, str) and item else None)
        return out

    def _translate_batch_primary(self, texts: List[str], source_lang: str, target_lang: str,
                                 session: requests.Session, timeout: float) -> List[Optional[str]]:
        results: List[Optional[str]] = list(texts)
        pending = [i for i, t in enumerate(texts) if t and t.strip()]
        for start in range(0, len(pending), self.BATCH_CHUNK):
            chunk = pending[start:start + self.BATCH_CHUNK]
            translated = self._translate_chunk([texts[i] for i in chunk], source_lang, target_lang, session, timeout)
            for i, t in zip(chunk, translated):
                results[i] = t
        return results

    def _translate_single(self, text: str, source_lang: str, target_lang: str,
                          session: requests.Session, timeout: float) -> Optional[str]:
        """Legacy per-text request. None when the text didn't translate."""
        params = {
            'client': self.SINGLE_CLIENT,
            'sl': source_lang,
            'tl': target_lang,
            'dt': 't',
            'q': text,
        }
        response = session.get(self.SINGLE_URL, params=params, timeout=timeout)
        if response.status_code != 200:
            logger.warning(f"Translation request failed: {response.status_code}")
            if response.status_code in (429, 403):
                raise RateLimitError(f"Google Translate blocked the per-text client ({response.status_code})")
            return None

        # Nested arrays: [[["translated","original",null,null,10], ...], null, "ja", ...]
        result = response.json()
        if not (result and isinstance(result, list) and isinstance(result[0], list)):
            return None
        translated = "".join(seg[0] or "" for seg in result[0] if seg and isinstance(seg, list))
        return translated or None

    def _translate_batch_fallback(self, texts: List[str], source_lang: str, target_lang: str,
                                  session: requests.Session, timeout: float) -> List[Optional[str]]:
        results: List[Optional[str]] = list(texts)
        pending = [i for i, t in enumerate(texts) if t and t.strip()]
        if not pending:
            return results

        # Once one request is blocked the rest would only deepen the block, so they skip the network.
        stop = threading.Event()

        def work(index: int, text: str):
            if stop.is_set():
                return index, None, None
            try:
                return index, self._translate_single(text, source_lang, target_lang, session, timeout), None
            except (RateLimitError, requests.exceptions.ConnectionError, requests.exceptions.Timeout) as e:
                stop.set()
                return index, None, e
            except Exception as e:
                logger.warning(f"Failed to translate text at index {index}: {e}")
                return index, None, None

        first_error = None
        with ThreadPoolExecutor(max_workers=min(10, len(pending))) as executor:
            futures = [executor.submit(work, i, texts[i]) for i in pending]
            for future in as_completed(futures):
                index, translated, error = future.result()
                results[index] = translated
                if error is not None and first_error is None:
                    first_error = error

        if first_error is not None:
            raise first_error
        return results

    def _run_ladder(self, texts: List[str], source_lang: str, target_lang: str,
                    timeout: float = 10.0) -> List[Optional[str]]:
        now = time.time()
        if now < self._blocked_until:
            raise RateLimitError(BLOCKED_MESSAGE)
        if self._use_fallback and now - self._fallback_since > self.PRIMARY_RETRY_SECONDS:
            self._use_fallback = False

        session = requests.Session()
        session.headers.update({'User-Agent': self.USER_AGENT})
        try:
            if not self._use_fallback:
                try:
                    return self._translate_batch_primary(texts, source_lang, target_lang, session, timeout)
                except RateLimitError as e:
                    logger.warning(f"{e}, switching to the per-text client")
                    self._use_fallback = True
                    self._fallback_since = time.time()
            try:
                return self._translate_batch_fallback(texts, source_lang, target_lang, session, timeout)
            except RateLimitError as e:
                logger.warning(f"{e}, both clients blocked")
                # Start from the top after the cooldown so a lifted block on the batch client is picked up
                self._use_fallback = False
                self._blocked_until = time.time() + self.BLOCK_COOLDOWN_SECONDS
                raise RateLimitError(BLOCKED_MESSAGE) from e
        except requests.exceptions.ConnectionError as e:
            logger.error(f"Free Translate connection error: {e}")
            raise NetworkError("No internet connection") from e
        except requests.exceptions.Timeout as e:
            logger.error(f"Free Translate timeout error: {e}")
            raise NetworkError("Connection timed out") from e
        finally:
            session.close()

    async def translate(self, text: str, source_lang: str, target_lang: str) -> str:
        if not text or not text.strip():
            return text
        results = await self.translate_batch([text], source_lang, target_lang)
        return results[0] if results and results[0] is not None else text

    async def translate_batch(self, texts: List[str], source_lang: str, target_lang: str) -> List[str]:
        """Translate multiple texts. Failed items come back as None."""
        if not texts:
            return texts

        src = self._map_language(source_lang)
        tgt = self._map_language(target_lang)
        logger.debug(f"Batch translating {len(texts)} texts: {src} -> {tgt}")

        results = await asyncio.to_thread(self._run_ladder, texts, src, tgt)

        logger.debug(f"Batch translation complete: {len(results)} results")
        return results

    async def test_network(self) -> tuple:
        def _probe():
            try:
                result = self._run_ladder(["ok"], "en", "en", timeout=4.0)
            except RateLimitError:
                return False, "Blocked by Google for your network"
            except NetworkError:
                return False, "Network unreachable"
            except Exception as e:
                return False, f"Probe failed: {type(e).__name__}"
            if result and result[0]:
                return True, ""
            return False, "Service error"

        return await asyncio.to_thread(_probe)
