# providers/free_translate.py
# Free translation using direct HTTP requests to Google Translate

import asyncio
import logging
import urllib.parse
from typing import List
from concurrent.futures import ThreadPoolExecutor, as_completed

import requests

from .base import TranslationProvider, ProviderType, NetworkError, RateLimitError

logger = logging.getLogger(__name__)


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

    # Free Google Translate endpoint (unofficial)
    TRANSLATE_URL = "https://translate.googleapis.com/translate_a/single"

    # Shared so the status probe sends the same headers as real translations.
    USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'

    def __init__(self):
        """Initialize the free translation provider."""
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

    def _translate_single(self, text: str, source_lang: str, target_lang: str, session: requests.Session = None) -> str:
        """
        Translate a single text using the free Google Translate API.

        This uses the same endpoint that Google Translate web interface uses.

        Args:
            text: Text to translate
            source_lang: Source language code
            target_lang: Target language code
            session: Optional requests.Session for connection reuse
        """
        if not text or not text.strip():
            return text

        try:
            params = {
                'client': 'gtx',
                'sl': source_lang,
                'tl': target_lang,
                'dt': 't',
                'q': text
            }

            headers = {'User-Agent': self.USER_AGENT}

            # Use session if provided, otherwise use requests directly
            if session:
                response = session.get(
                    self.TRANSLATE_URL,
                    params=params,
                    timeout=10.0,
                    headers=headers
                )
            else:
                response = requests.get(
                    self.TRANSLATE_URL,
                    params=params,
                    timeout=10.0,
                    headers=headers
                )

            if response.status_code != 200:
                logger.warning(f"Translation request failed: {response.status_code}")
                if response.status_code == 429:
                    raise RateLimitError("Google Translate rate limit reached (429)")
                if response.status_code == 403:
                    raise RateLimitError("Google Translate blocked the request (403)")
                return None

            # Parse response - it returns nested arrays
            # [[["translated text","original text",null,null,10]],null,"ja",...]
            result = response.json()

            if result and isinstance(result, list) and len(result) > 0:
                translations = result[0]
                if translations and isinstance(translations, list):
                    # Combine all translation segments
                    translated_text = ""
                    for segment in translations:
                        if segment and isinstance(segment, list) and len(segment) > 0:
                            translated_text += segment[0] or ""
                    if translated_text:
                        return translated_text

            return None

        except RateLimitError:
            raise
        except requests.exceptions.ConnectionError as e:
            logger.error(f"Free Translate connection error: {e}")
            raise NetworkError("No internet connection") from e
        except requests.exceptions.Timeout as e:
            logger.error(f"Free Translate timeout error: {e}")
            raise NetworkError("Connection timed out") from e
        except Exception as e:
            logger.error(f"Translation error: {e}")
            return None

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
        if not text or not text.strip():
            return text

        src = self._map_language(source_lang)
        tgt = self._map_language(target_lang)

        logger.debug(f"Translating: {src} -> {tgt}, text length: {len(text)}")

        # Run translation in thread pool to not block event loop
        result = await asyncio.to_thread(
            self._translate_single, text, src, tgt
        )

        return result if result is not None else text

    async def translate_batch(self, texts: List[str], source_lang: str, target_lang: str) -> List[str]:
        """
        Translate multiple texts in parallel.

        Args:
            texts: List of texts to translate
            source_lang: Source language code
            target_lang: Target language code

        Returns:
            List of translated texts
        """
        if not texts:
            return texts

        src = self._map_language(source_lang)
        tgt = self._map_language(target_lang)

        logger.debug(f"Batch translating {len(texts)} texts in parallel: {src} -> {tgt}")

        # Run parallel translation in thread pool
        def do_parallel_translate():
            # Use a session for connection reuse
            session = requests.Session()
            session.headers.update({'User-Agent': self.USER_AGENT})

            # Prepare results list with same length as input
            results = [None] * len(texts)

            # Limit concurrent requests to avoid rate limiting
            max_workers = min(10, len(texts))

            def translate_with_index(index: int, text: str):
                """Translate text and return with its original index."""
                if not text or not text.strip():
                    return index, text, None
                try:
                    # None means this item failed - keep it None so it isn't cached as a real result
                    translated = self._translate_single(text, src, tgt, session)
                    return index, translated, None
                except (NetworkError, RateLimitError) as e:
                    # Propagate network and rate limit errors - don't silently fail
                    return index, text, e
                except Exception as e:
                    logger.warning(f"Failed to translate text at index {index}: {e}")
                    return index, None, None

            first_error = None
            try:
                with ThreadPoolExecutor(max_workers=max_workers) as executor:
                    # Submit all translation tasks
                    futures = {
                        executor.submit(translate_with_index, i, text): i
                        for i, text in enumerate(texts)
                    }

                    # Collect results as they complete
                    for future in as_completed(futures):
                        try:
                            index, translated, error = future.result()
                            results[index] = translated
                            if error is not None and first_error is None:
                                first_error = error
                        except Exception as e:
                            index = futures[future]
                            logger.warning(f"Translation future failed for index {index}: {e}")
                            results[index] = None

            finally:
                session.close()

            # If a request failed in a way the user should see, raise it after cleanup
            if first_error:
                raise first_error

            return results

        results = await asyncio.to_thread(do_parallel_translate)

        logger.debug(f"Batch translation complete: {len(results)} results")
        return results

    async def test_network(self) -> tuple:
        def _probe():
            params = {
                "client": "gtx",
                "sl": "en",
                "tl": "en",
                "dt": "t",
                "q": "ok",
            }
            try:
                resp = requests.get(self.TRANSLATE_URL, params=params, timeout=4,
                                    headers={'User-Agent': self.USER_AGENT})
            except (requests.ConnectionError, requests.Timeout):
                return False, "Network unreachable"
            except Exception as e:
                return False, f"Probe failed: {type(e).__name__}"
            code = resp.status_code
            if code == 200:
                return True, ""
            if code == 429:
                return False, "Rate limited"
            if code == 403:
                return False, "Blocked by Google, 403"
            return False, f"Service error ({code})"

        return await asyncio.to_thread(_probe)
