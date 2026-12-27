# providers/free_translate.py
# Free translation using direct HTTP requests to Google Translate

import asyncio
import logging
import threading
import time
from typing import List, Optional
from concurrent.futures import ThreadPoolExecutor, as_completed
from http.cookiejar import DefaultCookiePolicy

import requests
from urllib3.exceptions import ProtocolError

from .base import TranslationProvider, ProviderType, NetworkError, RateLimitError
from .translation_postprocess import join_wrapped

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
        'he': 'he',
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
        'bs': 'bs',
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
    VERSIONS_COOLDOWN_SECONDS = 300
    KEEP_CONNECTION_SECONDS = 200

    def __init__(self):
        self._use_fallback = False
        self._fallback_since = 0.0
        self._blocked_until = 0.0
        self._versions_blocked_until = 0.0
        self._session: Optional[requests.Session] = None
        self._session_used = 0.0
        self._session_slept = 0.0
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

    def _new_session(self) -> requests.Session:
        session = requests.Session()
        session.headers.update({'User-Agent': self.USER_AGENT})
        # A kept session would send Google's cookies back with every request.
        session.cookies.set_policy(DefaultCookiePolicy(allowed_domains=[]))
        self._session = session
        return session

    def _request(self, method: str, url: str, **options) -> requests.Response:
        """Keeps the connection open between requests. One that rested for long, or through a sleep of the device, may be dead without a sign."""
        now = time.monotonic()
        # The one clock runs on during a sleep, the other does not.
        slept = time.clock_gettime(time.CLOCK_BOOTTIME) - now
        session = self._session
        if session is None or now - self._session_used > self.KEEP_CONNECTION_SECONDS or abs(slept - self._session_slept) > 1:
            session = self._new_session()
        self._session_used, self._session_slept = now, slept
        try:
            return session.request(method, url, **options)
        except requests.exceptions.ConnectionError as e:
            if not e.args or not isinstance(e.args[0], ProtocolError):
                raise
            return self._new_session().request(method, url, **options)
        except requests.exceptions.Timeout:
            self._session = None
            raise

    def _translate_chunk(self, texts: List[str], source_lang: str, target_lang: str,
                         timeout: float, client: str = BATCH_CLIENT, text_format: str = 'text') -> List[Optional[str]]:
        """One request for a whole chunk. None marks an item that didn't come back usable."""
        response = self._request(
            'POST', self.BATCH_URL,
            params={'client': client, 'sl': source_lang, 'tl': target_lang, 'format': text_format},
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
                                 timeout: float) -> List[Optional[str]]:
        results: List[Optional[str]] = list(texts)
        pending = [i for i, t in enumerate(texts) if t and t.strip()]
        for start in range(0, len(pending), self.BATCH_CHUNK):
            chunk = pending[start:start + self.BATCH_CHUNK]
            translated = self._translate_chunk([texts[i] for i in chunk], source_lang, target_lang, timeout)
            for i, t in zip(chunk, translated):
                results[i] = t
        return results

    def _request_single(self, text: str, source_lang: str, target_lang: str,
                        timeout: float, parts: List[str]) -> Optional[list]:
        params = {
            'client': self.SINGLE_CLIENT,
            'sl': source_lang,
            'tl': target_lang,
            'dt': parts,
            'q': text,
        }
        response = self._request('GET', self.SINGLE_URL, params=params, timeout=timeout)
        if response.status_code != 200:
            logger.warning(f"Translation request failed: {response.status_code}")
            if response.status_code in (429, 403):
                raise RateLimitError(f"Google Translate blocked the per-text client ({response.status_code})")
            return None

        # Nested arrays: [[["translated","original",null,null,10], ...], null, "ja", ...]
        result = response.json()
        return result if result and isinstance(result, list) and isinstance(result[0], list) else None

    @staticmethod
    def _joined(result: list) -> str:
        return "".join(seg[0] or "" for seg in result[0] if seg and isinstance(seg, list))

    def _translate_single(self, text: str, source_lang: str, target_lang: str,
                          timeout: float) -> Optional[str]:
        """Legacy per-text request. None when the text didn't translate."""
        result = self._request_single(text, source_lang, target_lang, timeout, ['t'])
        return (self._joined(result) or None) if result else None

    def _versions_of(self, result: list) -> List[str]:
        """The text as this client translates it, then the same with every sentence in its other version where that is shorter."""
        whole = shorter = self._joined(result)
        for sentence in (result[5] if len(result) > 5 and isinstance(result[5], list) else []):
            options = sentence[2] if isinstance(sentence, list) and len(sentence) > 2 and isinstance(sentence[2], list) else []
            options = [o[0] for o in options if isinstance(o, list) and o and isinstance(o[0], str)]
            # Only the second one: those after it are other meanings of the word.
            if len(options) > 1 and options[1] and len(options[1]) < len(options[0]):
                shorter = shorter.replace(options[0], options[1], 1)
        return [v for v in dict.fromkeys((whole, shorter)) if v.strip()]

    def _extras_wait(self) -> bool:
        """Shorter versions and coloured words leave the per-text client alone while normal translation needs it."""
        now = time.time()
        in_use = self._use_fallback and now - self._fallback_since < self.PRIMARY_RETRY_SECONDS
        return in_use or now < max(self._versions_blocked_until, self._blocked_until)

    def _run_versions(self, texts: List[str], source_lang: str, target_lang: str, timeout: float) -> List[Optional[List[str]]]:
        results: List[Optional[List[str]]] = [None] * len(texts)
        if self._extras_wait():
            return results
        stop = threading.Event()

        def work(text: str) -> Optional[List[str]]:
            if stop.is_set():
                return None
            try:
                result = self._request_single(text, source_lang, target_lang, timeout, ['t', 'at'])
                return self._versions_of(result) if result else None
            except RateLimitError as e:
                logger.warning(f"{e}, no shorter translations for a while")
                self._versions_blocked_until = time.time() + self.VERSIONS_COOLDOWN_SECONDS
                stop.set()
            except requests.exceptions.RequestException as e:
                logger.warning(f"Shorter translation request failed: {e}")
                stop.set()
            except Exception as e:
                logger.warning(f"Unexpected answer for a shorter translation: {e}")
            return None

        with ThreadPoolExecutor(max_workers=min(4, len(texts))) as executor:
            return list(executor.map(work, texts))

    async def translate_versions(self, texts: List[str], source_lang: str, target_lang: str) -> List[Optional[List[str]]]:
        """Other translations of each text, None where no answer came. A block here never stops normal translation."""
        if not texts:
            return []
        return await asyncio.to_thread(self._run_versions, [join_wrapped(t) for t in texts], self._map_language(source_lang), self._map_language(target_lang), 5.0)

    def _run_marked(self, texts: List[str], source_lang: str, target_lang: str, timeout: float) -> List[Optional[str]]:
        if self._extras_wait():
            return [None] * len(texts)
        try:
            # The client of the per-text requests: the batch one drops some of the marked texts.
            return self._translate_chunk(texts, source_lang, target_lang, timeout, client=self.SINGLE_CLIENT, text_format='html')
        except RateLimitError as e:
            logger.warning(f"{e}, coloured words are not looked up for a while")
            self._versions_blocked_until = time.time() + self.VERSIONS_COOLDOWN_SECONDS
        except requests.exceptions.RequestException as e:
            logger.warning(f"Looking up coloured words failed: {e}")
        return [None] * len(texts)

    async def translate_marked(self, texts: List[str], source_lang: str, target_lang: str) -> List[Optional[str]]:
        """Translates html and keeps its tags, None where no answer came. A block here never stops normal translation."""
        if not texts:
            return []
        return await asyncio.to_thread(self._run_marked, texts[:self.BATCH_CHUNK], self._map_language(source_lang), self._map_language(target_lang), 3.0)

    def _translate_batch_fallback(self, texts: List[str], source_lang: str, target_lang: str,
                                  timeout: float) -> List[Optional[str]]:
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
                return index, self._translate_single(text, source_lang, target_lang, timeout), None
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

        try:
            if not self._use_fallback:
                try:
                    return self._translate_batch_primary(texts, source_lang, target_lang, timeout)
                except RateLimitError as e:
                    logger.warning(f"{e}, switching to the per-text client")
                    self._use_fallback = True
                    self._fallback_since = time.time()
            try:
                return self._translate_batch_fallback(texts, source_lang, target_lang, timeout)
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

        # Google translates every row on its own, so a wrapped sentence has to reach it as one line
        results = await asyncio.to_thread(self._run_ladder, [join_wrapped(t) for t in texts], src, tgt)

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
