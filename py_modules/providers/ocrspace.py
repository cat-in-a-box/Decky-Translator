# providers/ocrspace.py
# OCR.space free OCR provider

import asyncio
import base64
import logging
import json
import os
import subprocess
from datetime import datetime, date
from typing import List, Optional

import requests

from .base import OCRProvider, ProviderType, TextRegion, NetworkError, RateLimitError
from . import python_runtime

logger = logging.getLogger(__name__)

# Daily request limit for free tier
DAILY_LIMIT = 500

# Rate limit: 10 requests per 600 seconds (10 minutes)
RATE_LIMIT_REQUESTS = 10
RATE_LIMIT_WINDOW = 600  # seconds

# Maximum file size for OCR.space free tier (1MB)
MAX_FILE_SIZE = 1024 * 1024


class OCRSpaceProvider(OCRProvider):
    """OCR provider using OCR.space free API."""

    # Language code mapping: our codes -> OCR.space codes
    LANGUAGE_MAP = {
        'auto': 'eng',  # Default to English for auto (Engine 2 supports auto)
        'en': 'eng',
        'ja': 'jpn',
        'zh-CN': 'chs',
        'zh-TW': 'cht',
        'ko': 'kor',
        'de': 'ger',
        'fr': 'fre',
        'es': 'spa',
        'it': 'ita',
        'pt': 'por',
        'ru': 'rus',
        'ar': 'ara',
        'el': 'gre',
        'fi': 'fin',
        'nl': 'dut',
        'no': 'nor',
        'pl': 'pol',
        'tr': 'tur',
        'uk': 'ukr',
        'hi': 'hin',
        'th': 'tha',
        'vi': 'vie',
        'ro': 'rum',
        'bg': 'bul',
        'hr': 'hrv',
        # OCR.space has no Bosnian code, Croatian has the same letters
        'bs': 'hrv',
        'cs': 'cze',
        'hu': 'hun',
        'sv': 'swe',
        'da': 'dan',
        # OCR.space has no Indonesian code; its Latin recognizer reads it fine under eng
        'id': 'eng',
    }

    # Languages that benefit from Engine 2 (Asian languages)
    ASIAN_LANGUAGES = {'ja', 'zh-CN', 'zh-TW', 'ko'}

    SUPPORTED_LANGUAGES = list(LANGUAGE_MAP.keys())

    def __init__(self, api_key: str = "helloworld", data_dir: str = ""):
        """
        Initialize the OCR.space provider.

        Args:
            api_key: OCR.space API key. Defaults to "helloworld" (free tier).
                     For production use, get a free key at https://ocr.space/ocrapi/freekey
            data_dir: Directory to store usage tracking data
        """
        self._api_key = api_key
        self._endpoint = "https://api.ocr.space/parse/image"
        self._data_dir = data_dir or os.environ.get(
            "DECKY_PLUGIN_SETTINGS_DIR",
            "/home/deck/homebrew/settings"
        )
        self._usage_file = os.path.join(self._data_dir, "ocrspace_usage.json")
        logger.debug("OCRSpaceProvider initialized")

    def _load_usage(self) -> dict:
        """Load usage data from file."""
        try:
            if os.path.exists(self._usage_file):
                with open(self._usage_file, 'r') as f:
                    data = json.load(f)
                    # Ensure timestamps list exists
                    if "timestamps" not in data:
                        data["timestamps"] = []
                    return data
        except Exception as e:
            logger.warning(f"Failed to load usage data: {e}")
        return {"date": "", "count": 0, "timestamps": []}

    def _save_usage(self, usage: dict) -> None:
        """Save usage data to file."""
        try:
            os.makedirs(os.path.dirname(self._usage_file), exist_ok=True)
            with open(self._usage_file, 'w') as f:
                json.dump(usage, f)
        except Exception as e:
            logger.warning(f"Failed to save usage data: {e}")

    def _track_rate_limit(self) -> None:
        """Track request timestamp for rate limiting (called BEFORE API request)."""
        today = date.today().isoformat()
        now = datetime.now().timestamp()
        usage = self._load_usage()

        # Reset counter if it's a new day
        if usage.get("date") != today:
            usage = {"date": today, "count": 0, "timestamps": []}

        # Add current timestamp for rate limit tracking
        timestamps = usage.get("timestamps", [])
        timestamps.append(now)
        # Keep only timestamps within the rate limit window
        cutoff = now - RATE_LIMIT_WINDOW
        usage["timestamps"] = [ts for ts in timestamps if ts > cutoff]

        self._save_usage(usage)
        logger.debug(f"OCR.space rate tracked: {len(usage['timestamps'])}/{RATE_LIMIT_REQUESTS}")

    def _increment_daily_count(self) -> None:
        """Increment the daily usage counter (called AFTER successful OCR)."""
        today = date.today().isoformat()
        usage = self._load_usage()

        # Reset counter if it's a new day
        if usage.get("date") != today:
            usage = {"date": today, "count": 0, "timestamps": usage.get("timestamps", [])}

        usage["count"] = usage.get("count", 0) + 1

        self._save_usage(usage)
        logger.debug(f"OCR.space daily usage: {usage['count']}/{DAILY_LIMIT}")

    def get_usage_stats(self) -> dict:
        """
        Get current usage statistics.

        Returns:
            Dictionary with daily usage and rate limit info
        """
        today = date.today().isoformat()
        now = datetime.now().timestamp()
        usage = self._load_usage()

        # Reset if it's a new day
        if usage.get("date") != today:
            used = 0
            timestamps = []
        else:
            used = usage.get("count", 0)
            timestamps = usage.get("timestamps", [])

        # Filter timestamps to only include those within the rate limit window
        cutoff = now - RATE_LIMIT_WINDOW
        recent_timestamps = [ts for ts in timestamps if ts > cutoff]
        rate_used = len(recent_timestamps)

        # Calculate seconds until oldest timestamp expires (rate limit resets)
        if recent_timestamps and rate_used >= RATE_LIMIT_REQUESTS:
            oldest = min(recent_timestamps)
            seconds_until_reset = max(0, int((oldest + RATE_LIMIT_WINDOW) - now))
        else:
            seconds_until_reset = 0

        return {
            "used": used,
            "limit": DAILY_LIMIT,
            "remaining": max(0, DAILY_LIMIT - used),
            "date": today,
            # Rate limit info (10 requests per 600 seconds)
            "rate_used": rate_used,
            "rate_limit": RATE_LIMIT_REQUESTS,
            "rate_remaining": max(0, RATE_LIMIT_REQUESTS - rate_used),
            "rate_window": RATE_LIMIT_WINDOW,
            "rate_reset_seconds": seconds_until_reset
        }

    @property
    def name(self) -> str:
        return "OCR.space"

    @property
    def provider_type(self) -> ProviderType:
        return ProviderType.OCR_SPACE

    def is_available(self, language: str = "auto") -> bool:
        """Check if OCR is available for the given language."""
        return language in self.SUPPORTED_LANGUAGES

    def get_supported_languages(self) -> List[str]:
        """Return list of supported language codes."""
        return self.SUPPORTED_LANGUAGES.copy()

    def _get_ocr_language(self, language: str) -> str:
        """Map our language code to OCR.space language code."""
        return self.LANGUAGE_MAP.get(language, 'eng')

    def _get_engine(self, language: str) -> int:
        """
        Select OCR engine based on language.
        Engine 2 is better for Asian languages.
        """
        if language in self.ASIAN_LANGUAGES:
            return 2
        return 1

    def _compress_image(self, image_data: bytes) -> bytes:
        """
        Compress image to fit within OCR.space size limit (1MB).
        Spawns a Python 3.13 subprocess for PIL access, since the Decky main
        process runs Python 3.11 and can't load cp313 C extensions.
        """
        if len(image_data) <= MAX_FILE_SIZE:
            return image_data

        logger.debug(f"Image size {len(image_data)} bytes exceeds limit, compressing...")

        try:
            plugin_dir = os.environ.get("DECKY_PLUGIN_DIR", "")
            python_path = python_runtime.find_python(plugin_dir)
            if not python_path:
                logger.error(
                    "Image compression unavailable: no Python 3.13 runtime found. "
                    "Image will be sent uncompressed and likely rejected by OCR.space."
                )
                return image_data

            script = """
import sys, io
from PIL import Image

data = sys.stdin.buffer.read()
img = Image.open(io.BytesIO(data))
if img.mode in ('RGBA', 'P'):
    img = img.convert('RGB')

max_size = int(sys.argv[1])
quality = 85
scale = 1.0

while True:
    out = io.BytesIO()
    if scale < 1.0:
        new_size = (int(img.width * scale), int(img.height * scale))
        img.resize(new_size, Image.Resampling.LANCZOS).save(out, format='JPEG', quality=quality, optimize=True)
    else:
        img.save(out, format='JPEG', quality=quality, optimize=True)
    result = out.getvalue()
    if len(result) <= max_size:
        sys.stdout.buffer.write(result)
        break
    if quality > 50:
        quality -= 10
    elif scale > 0.5:
        scale -= 0.1
        quality = 85
    else:
        out = io.BytesIO()
        new_size = (int(img.width * 0.5), int(img.height * 0.5))
        img.resize(new_size, Image.Resampling.LANCZOS).save(out, format='JPEG', quality=40, optimize=True)
        sys.stdout.buffer.write(out.getvalue())
        break
"""
            env = os.environ.copy()
            # Use plugin's py_modules for Pillow
            plugin_dir = os.environ.get("DECKY_PLUGIN_DIR", "")
            if plugin_dir:
                bin_pm = os.path.join(plugin_dir, "bin", "py_modules")
                root_pm = os.path.join(plugin_dir, "py_modules")
                paths = [p for p in [bin_pm, root_pm] if os.path.exists(p)]
                if paths:
                    env['PYTHONPATH'] = os.pathsep.join(paths)
            env['PYTHONNOUSERSITE'] = '1'

            result = subprocess.run(
                [python_path, '-S', '-c', script, str(MAX_FILE_SIZE)],
                input=image_data,
                capture_output=True,
                timeout=30,
                env=env,
            )

            if result.returncode != 0:
                logger.error(f"Image compression subprocess failed: {result.stderr.decode()[:500]}")
                return image_data

            compressed = result.stdout
            if not compressed:
                logger.error("Image compression subprocess returned empty output")
                return image_data
            logger.debug(f"Compressed to {len(compressed)} bytes via subprocess")
            return compressed

        except Exception as e:
            logger.error(f"Image compression failed: {e}")
            return image_data

    async def recognize(self, image_data: bytes, language: str = "auto") -> List[TextRegion]:
        """
        Perform OCR using OCR.space API.

        Args:
            image_data: Raw image bytes (PNG/JPEG)
            language: Language code

        Returns:
            List of TextRegion objects
        """
        try:
            # Compress image if needed
            image_data = self._compress_image(image_data)

            # Encode image to base64
            image_base64 = base64.b64encode(image_data).decode('utf-8')

            # Detect image type from magic bytes
            file_type = 'image/png'
            if image_data[:2] == b'\xff\xd8':
                file_type = 'image/jpeg'
            elif image_data[:4] == b'\x89PNG':
                file_type = 'image/png'

            # Get OCR language and engine
            ocr_language = self._get_ocr_language(language)
            engine = self._get_engine(language)

            # Prepare request
            payload = {
                'apikey': self._api_key,
                'base64Image': f'data:{file_type};base64,{image_base64}',
                'language': ocr_language,
                'isOverlayRequired': 'true',  # Need this for bounding boxes
                'OCREngine': str(engine),
                'scale': 'true',  # Improves accuracy
                'isTable': 'false',
            }

            def do_request():
                return requests.post(
                    self._endpoint,
                    data=payload,
                    timeout=30.0
                )

            # Track rate limit BEFORE making the request (API counts all attempts)
            self._track_rate_limit()

            logger.debug(f"Sending request to OCR.space (lang={ocr_language}, engine={engine})")
            response = await asyncio.to_thread(do_request)

            if response.status_code == 403:
                # Rate limit exceeded
                logger.error(f"OCR.space API error: {response.status_code}")
                logger.error(f"Response: {response.text[:500]}")
                # Check if it's the rate limit message
                if "maximum" in response.text.lower() and "seconds" in response.text.lower():
                    # Get the actual reset time from usage stats
                    usage_stats = self.get_usage_stats()
                    reset_seconds = usage_stats.get("rate_reset_seconds", 600)
                    reset_minutes = max(1, (reset_seconds + 59) // 60)  # Round up to nearest minute
                    raise RateLimitError(f"Rate limit reached. Please wait {reset_minutes} min")
                raise RateLimitError("Rate limit reached. Please wait 10 min")

            if response.status_code != 200:
                logger.error(f"OCR.space API error: {response.status_code}")
                logger.error(f"Response: {response.text[:500]}")
                return []

            result = response.json()
            text_regions = self._parse_response(result)

            # Only increment daily counter on successful recognition
            if text_regions:
                self._increment_daily_count()

            return text_regions

        except requests.exceptions.ConnectionError as e:
            logger.error(f"OCR.space connection error: {e}")
            raise NetworkError("No internet connection") from e
        except requests.exceptions.Timeout as e:
            logger.error(f"OCR.space timeout error: {e}")
            raise NetworkError("Connection timed out") from e
        except RateLimitError:
            # Re-raise rate limit errors so they can be handled by the caller
            raise
        except Exception as e:
            logger.error(f"OCR.space error: {e}")
            return []

    def _parse_response(self, result: dict) -> List[TextRegion]:
        """Parse OCR.space API response into TextRegion objects."""
        text_regions = []

        try:
            # Check for errors
            if result.get('IsErroredOnProcessing', False):
                error_msg = result.get('ErrorMessage', ['Unknown error'])
                logger.error(f"OCR.space processing error: {error_msg}")
                return []

            parsed_results = result.get('ParsedResults', [])
            if not parsed_results:
                logger.warning("No parsed results from OCR.space")
                return []

            for parsed_result in parsed_results:
                exit_code = parsed_result.get('FileParseExitCode', -1)
                if exit_code != 1:
                    logger.warning(f"OCR.space exit code: {exit_code}")
                    continue

                # Get text overlay with bounding boxes
                text_overlay = parsed_result.get('TextOverlay', {})
                lines = text_overlay.get('Lines', [])

                logger.debug(f"Found {len(lines)} lines from OCR.space")

                for line_idx, line in enumerate(lines):
                    region = self._parse_line(line, line_idx)
                    if region:
                        text_regions.append(region)

                # If no overlay, fall back to plain text
                if not lines:
                    parsed_text = parsed_result.get('ParsedText', '').strip()
                    if parsed_text:
                        logger.debug("Using plain text fallback (no overlay)")
                        # Create a single region for all text
                        text_regions.append(TextRegion(
                            text=parsed_text,
                            rect={"left": 0, "top": 0, "right": 100, "bottom": 100},
                            confidence=0.8,
                            is_dialog=True
                        ))

        except Exception as e:
            logger.error(f"Error parsing OCR.space response: {e}")

        logger.debug(f"Extracted {len(text_regions)} text regions from OCR.space")
        return text_regions

    def _parse_line(self, line: dict, line_idx: int) -> TextRegion:
        """Parse a line from the OCR.space response."""
        try:
            words = line.get('Words', [])
            if not words:
                return None

            # Combine words to get line text
            line_text = ' '.join(w.get('WordText', '') for w in words).strip()
            if not line_text:
                return None

            # Calculate bounding box from all words
            all_left = []
            all_top = []
            all_right = []
            all_bottom = []

            for word in words:
                left = word.get('Left', 0)
                top = word.get('Top', 0)
                width = word.get('Width', 0)
                height = word.get('Height', 0)

                all_left.append(left)
                all_top.append(top)
                all_right.append(left + width)
                all_bottom.append(top + height)

            if not all_left:
                return None

            # Determine if dialog
            is_dialog = len(line_text) > 15 or any(p in line_text for p in '.?!,:;"')

            return TextRegion(
                text=line_text,
                rect={
                    "left": min(all_left),
                    "top": min(all_top),
                    "right": max(all_right),
                    "bottom": max(all_bottom)
                },
                confidence=0.85,  # OCR.space doesn't provide per-line confidence
                is_dialog=is_dialog
            )
        except Exception as e:
            logger.debug(f"Error parsing line {line_idx}: {e}")
            return None

    async def test_network(self) -> tuple:
        def _probe():
            try:
                requests.head("https://api.ocr.space/parse/image", timeout=4)
                return True, ""
            except (requests.ConnectionError, requests.Timeout):
                return False, "Network unreachable"
            except Exception as e:
                return False, f"Probe failed: {type(e).__name__}"

        return await asyncio.to_thread(_probe)
