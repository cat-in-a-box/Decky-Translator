# providers/gemini_vision.py
# Gemini Vision provider -- combined OCR + translation in a single API call

import base64
import json
import logging
import re
import struct
from typing import List, Optional
from urllib.parse import quote

import requests

from .base import (
    OCRProvider,
    ProviderType,
    TextRegion,
    NetworkError,
    ApiKeyError,
    RateLimitError,
    ModelGoneError,
    classify_google_error,
)

logger = logging.getLogger(__name__)

GEMINI_API_URL = "https://generativelanguage.googleapis.com/v1beta/models"
DEFAULT_MODEL = "gemini-3.5-flash-lite"
# Google keeps this name pointed at a living model, so it still works once the default is shut down.
_LAST_RESORT_MODEL = "gemini-flash-lite-latest"
# Google still lists these, but another model answers in their place.
REPLACED_MODELS = {
    "gemini-2.5-flash": "gemini-3.5-flash-lite",
    "gemini-2.5-pro": "gemini-3.8-flash",
    "gemini-3.1-flash-lite-preview": "gemini-3.1-flash-lite",
    "gemini-3.5-flash": "gemini-3.6-flash",
    "gemini-3.7-flash": "gemini-3.8-flash",
    "gemini-4-argon": "gemini-4-carbon",
    "gemini-4-helium": "gemini-helium",
}
# Gemini 3 only knows thinking levels; the 2.x line only knows a token budget, where 0 switches thinking off.
_BUDGET_THINKING_PREFIXES = ("gemini-2.", "gemini-1.")
# Settings to try in order; a 400 moves one step down and the step that works sticks for the session.
_THINKING_STEPS_BUDGET = ({"thinkingBudget": 0}, None)
_THINKING_STEPS_LEVEL = ({"thinkingLevel": "minimal"}, {"thinkingLevel": "low"}, None)
# These have no minimal level, so skip the request that would fail.
_START_AT_LOW_PREFIXES = ("gemini-3.7", "gemini-3.8", "gemini-4-")
# Models that take no screenshot, answer with something other than text or are tuned for another job.
_OTHER_JOB_MARKERS = ("tts", "image", "live", "audio", "transcribe", "computer-use", "embedding", "robotics", "omni", "customtools")
# Only the general models have a context this big, while speech, image and video models stay far below.
_MIN_INPUT_TOKENS = 1_000_000
REQUEST_TIMEOUT = 30

# Language code to natural name for the prompt
LANG_NAMES = {
    "auto": "auto-detect",
    "en": "English", "ja": "Japanese", "ko": "Korean",
    "zh-CN": "Simplified Chinese", "zh-TW": "Traditional Chinese",
    "de": "German", "fr": "French", "es": "Spanish",
    "it": "Italian", "pt": "Portuguese", "nl": "Dutch",
    "pl": "Polish", "tr": "Turkish", "ro": "Romanian",
    "vi": "Vietnamese", "fi": "Finnish", "ru": "Russian",
    "uk": "Ukrainian", "el": "Greek", "th": "Thai",
    "bg": "Bulgarian", "ar": "Arabic", "hi": "Hindi",
    "id": "Indonesian", "ms": "Malay", "sv": "Swedish",
    "da": "Danish", "no": "Norwegian", "cs": "Czech",
    "hu": "Hungarian", "he": "Hebrew", "hr": "Croatian",
}


def _get_png_dimensions(data: bytes) -> tuple:
    """Extract width and height from a PNG file header."""
    if len(data) < 24 or data[:4] != b'\x89PNG':
        return 0, 0
    width, height = struct.unpack('>II', data[16:24])
    return width, height


def _parse_json_response(text: str) -> Optional[list]:
    """
    Try to extract a JSON array from Gemini's response text.
    Three-tier parsing: direct, markdown-stripped, bracket-matched.
    """
    cleaned = text.strip()

    # Strip thinking tags
    cleaned = re.sub(r'<think>.*?</think>', '', cleaned, flags=re.DOTALL)
    cleaned = re.sub(r'<reasoning>.*?</reasoning>', '', cleaned, flags=re.DOTALL)
    cleaned = cleaned.strip()

    # Tier 1: direct parse
    try:
        result = json.loads(cleaned)
        if isinstance(result, list):
            return result
        if isinstance(result, dict) and "regions" in result:
            return result["regions"]
    except json.JSONDecodeError:
        pass

    # Tier 2: strip markdown code fences
    md_match = re.search(r'```(?:json)?\s*\n?(.*?)\n?\s*```', cleaned, re.DOTALL)
    if md_match:
        try:
            result = json.loads(md_match.group(1).strip())
            if isinstance(result, list):
                return result
            if isinstance(result, dict) and "regions" in result:
                return result["regions"]
        except json.JSONDecodeError:
            pass

    # Tier 3: find the outermost [...] by bracket matching
    start = cleaned.find('[')
    if start != -1:
        depth = 0
        for i in range(start, len(cleaned)):
            if cleaned[i] == '[':
                depth += 1
            elif cleaned[i] == ']':
                depth -= 1
                if depth == 0:
                    try:
                        return json.loads(cleaned[start:i + 1])
                    except json.JSONDecodeError:
                        break

    # Tier 4: truncated response recovery -- find all complete {...} objects
    # inside the outermost array, even if the array itself isn't closed
    if start != -1:
        regions = []
        obj_depth = 0
        obj_start = -1
        for i in range(start + 1, len(cleaned)):
            if cleaned[i] == '{':
                if obj_depth == 0:
                    obj_start = i
                obj_depth += 1
            elif cleaned[i] == '}':
                obj_depth -= 1
                if obj_depth == 0 and obj_start != -1:
                    try:
                        obj = json.loads(cleaned[obj_start:i + 1])
                        regions.append(obj)
                    except json.JSONDecodeError:
                        pass
                    obj_start = -1
        if regions:
            logger.warning(f"Recovered {len(regions)} regions from truncated response")
            return regions

    logger.warning("Failed to parse JSON from Gemini response")
    logger.debug(f"Response text: {cleaned[:500]}")
    return None


def _reads_screens(model: dict) -> bool:
    """Judged by what Google says about a model, because new names follow no pattern."""
    name = model.get("name", "").replace("models/", "")
    return (
        name.startswith("gemini-")
        and "generateContent" in model.get("supportedGenerationMethods", [])
        and bool(model.get("thinking"))
        and model.get("inputTokenLimit", 0) >= _MIN_INPUT_TOKENS
        and name not in REPLACED_MODELS
        and not any(marker in name for marker in _OTHER_JOB_MARKERS)
    )


def model_after(model: str) -> str:
    """The model to go on with once this one was shut down."""
    return REPLACED_MODELS.get(model) or (DEFAULT_MODEL if model != DEFAULT_MODEL else _LAST_RESORT_MODEL)


def _validate_region(region: dict) -> bool:
    """Check that a region dict has the required fields."""
    if not isinstance(region, dict):
        return False
    if "text" not in region or "box_2d" not in region:
        return False
    box = region["box_2d"]
    if not isinstance(box, list) or len(box) != 4:
        return False
    return all(isinstance(v, (int, float)) for v in box)


class GeminiVisionProvider(OCRProvider):
    """
    Uses Gemini Vision to detect and translate text in screenshots
    in a single API call. Returns TextRegion objects with translated_text set.
    """

    def __init__(self, api_key: str = "", model: str = DEFAULT_MODEL):
        self._api_key = api_key
        self._model = model
        self._target_language = "en"
        self._thinking_step = 1 if model.startswith(_START_AT_LOW_PREFIXES) else 0

    def set_api_key(self, api_key: str) -> None:
        self._api_key = api_key

    def set_target_language(self, target_lang: str) -> None:
        self._target_language = target_lang

    @property
    def name(self) -> str:
        return "Gemini Vision"

    @property
    def provider_type(self) -> ProviderType:
        return ProviderType.GEMINI_VISION

    def is_available(self, language: str = "auto") -> bool:
        return bool(self._api_key)

    def get_supported_languages(self) -> List[str]:
        return list(LANG_NAMES.keys())

    def _build_system_instruction(self) -> str:
        return (
            "You detect and translate text in game screenshots. "
            "For each text region, return its box_2d as [ymin, xmin, ymax, xmax] in normalized 0-1000 coordinates. "
            "Return a JSON array covering every readable text region in the image."
        )

    def _build_prompt(self, source_lang: str, target_lang: str) -> str:
        tgt_name = LANG_NAMES.get(target_lang, target_lang)

        source_hint = ""
        if source_lang and source_lang != "auto":
            src_name = LANG_NAMES.get(source_lang, source_lang)
            source_hint = f" The source language is {src_name}."

        prompt = (
            f"Detect the 2D bounding boxes of all visible text in this screenshot.\n"
            f"For each text region return: the original text, its translation to {tgt_name}, "
            f"and the box_2d coordinates.{source_hint}\n\n"
            f"Grouping rules:\n"
            f"- Merge text that shares the same font size, color, and belongs to the same visual block (e.g. a dialog box, tooltip, or paragraph).\n"
            f"- Keep text separate when it differs in font size, color, or visual style, even if spatially close.\n"
            f"- Each menu item, button label, stat value, or HUD element should be its own region.\n\n"
            f"If the text is already in {tgt_name}, set translated_text to the original text."
        )
        return prompt

    def _thinking_steps(self) -> tuple:
        if self._model.startswith(_BUDGET_THINKING_PREFIXES):
            return _THINKING_STEPS_BUDGET
        return _THINKING_STEPS_LEVEL

    def _thinking_config(self):
        steps = self._thinking_steps()
        return steps[min(self._thinking_step, len(steps) - 1)]

    def _key_header(self) -> dict:
        # A stray character from a bad paste would break the header, quoted it just makes the key invalid.
        return {"x-goog-api-key": quote(self._api_key)}

    def _call_api(self, image_data: bytes, prompt: str) -> str:
        url = f"{GEMINI_API_URL}/{self._model}:generateContent"

        image_b64 = base64.b64encode(image_data).decode('utf-8')

        payload = {
            "system_instruction": {
                "parts": [{"text": self._build_system_instruction()}]
            },
            "contents": [{
                "parts": [
                    {
                        "inline_data": {
                            "mime_type": "image/png",
                            "data": image_b64
                        }
                    },
                    {"text": prompt},
                ]
            }],
            "generationConfig": {
                "maxOutputTokens": 32768,
                "responseMimeType": "application/json",
                "responseSchema": {
                    "type": "ARRAY",
                    "items": {
                        "type": "OBJECT",
                        "properties": {
                            "text": {"type": "STRING"},
                            "translated_text": {"type": "STRING"},
                            "box_2d": {
                                "type": "ARRAY",
                                "items": {"type": "NUMBER"},
                            },
                        },
                        "required": ["text", "translated_text", "box_2d"],
                    },
                },
            }
        }
        thinking = self._thinking_config()
        if thinking is not None:
            payload["generationConfig"]["thinkingConfig"] = dict(thinking)

        try:
            response = requests.post(
                url,
                json=payload,
                timeout=REQUEST_TIMEOUT,
                headers=self._key_header()
            )
        except requests.ConnectionError as e:
            raise NetworkError(f"Cannot reach Gemini API: {e}")
        except requests.Timeout:
            raise NetworkError("Gemini API request timed out")

        if response.status_code == 400:
            try:
                body = response.json()
            except Exception:
                body = {}
            error_msg = body.get("error", {}).get("message", response.text[:200])
            if "API_KEY_INVALID" in str(error_msg) or "API key" in str(error_msg):
                raise ApiKeyError(f"Invalid Gemini API key: {error_msg}")
            # The 400 text is usually generic, so walk the thinking ladder before giving up on the request.
            steps = self._thinking_steps()
            if self._thinking_step < len(steps) - 1:
                self._thinking_step += 1
                logger.info(f"{self._model} rejected the request ({error_msg}), retrying with thinking {steps[self._thinking_step] or 'left at default'}")
                return self._call_api(image_data, prompt)
            raise NetworkError(f"Gemini API error (400): {error_msg}")
        elif response.status_code == 401 or response.status_code == 403:
            raise ApiKeyError("Invalid or unauthorized Gemini API key")
        elif response.status_code == 404:
            raise ModelGoneError(self._model)
        elif response.status_code == 429:
            raise RateLimitError("Gemini API rate limit exceeded. Check the quota for your key in AI Studio")
        elif response.status_code != 200:
            raise NetworkError(f"Gemini API error ({response.status_code}): {response.text[:200]}")

        result = response.json()

        usage = result.get("usageMetadata") or {}
        if usage:
            logger.info(
                f"Gemini tokens: prompt={usage.get('promptTokenCount', '?')}, "
                f"completion={usage.get('candidatesTokenCount', '?')}"
            )

        try:
            candidate = result["candidates"][0]
            # Log when generation stopped for any reason other than a clean finish
            finish_reason = candidate.get("finishReason")
            if finish_reason and finish_reason != "STOP":
                logger.warning(f"Gemini finishReason={finish_reason} (response likely incomplete)")

            parts = candidate["content"]["parts"]
            # Response may have multiple parts (e.g. thought + text).
            # The actual content is in the last part with a "text" key.
            for part in reversed(parts):
                if "text" in part:
                    return part["text"]
            raise KeyError("No text part found")
        except (KeyError, IndexError):
            logger.error(f"Unexpected Gemini response structure: {json.dumps(result)[:500]}")
            raise NetworkError("Unexpected response from Gemini API")

    async def recognize(self, image_data: bytes, language: str = "auto") -> List[TextRegion]:
        import asyncio

        if not self._api_key:
            raise ApiKeyError("Gemini API key not configured")

        img_width, img_height = _get_png_dimensions(image_data)
        if img_width == 0 or img_height == 0:
            logger.error("Could not read image dimensions from PNG header")
            return []

        prompt = self._build_prompt(language, self._target_language)

        response_text = await asyncio.to_thread(self._call_api, image_data, prompt)

        regions_data = _parse_json_response(response_text)
        if regions_data is None:
            return []

        raw_region_count = len(regions_data)
        text_regions = []
        for region in regions_data:
            if not _validate_region(region):
                continue

            box = region["box_2d"]  # [y_min, x_min, y_max, x_max]
            y_min, x_min, y_max, x_max = box

            # Clamp to valid range before converting to pixel coords
            x_min = max(0, min(1000, x_min))
            y_min = max(0, min(1000, y_min))
            x_max = max(0, min(1000, x_max))
            y_max = max(0, min(1000, y_max))

            rect = {
                "left": int(x_min * img_width / 1000),
                "top": int(y_min * img_height / 1000),
                "right": int(x_max * img_width / 1000),
                "bottom": int(y_max * img_height / 1000),
            }

            text = region.get("text", "").strip()
            translated = region.get("translated_text", "").strip()
            if not text:
                continue

            text_regions.append(TextRegion(
                text=text,
                rect=rect,
                confidence=0.9,
                translated_text=translated if translated else text,
            ))

        logger.info(
            f"Gemini Vision: {len(text_regions)}/{raw_region_count} valid regions"
        )
        for i, r in enumerate(text_regions):
            logger.debug(f"  [{i}] '{r.text}' -> '{r.translated_text}' at {r.rect}")

        return text_regions

    def list_available_models(self) -> List[str]:
        """Models of this key that can read a screenshot. Raises when Google does not give the list."""
        if not self._api_key:
            raise ApiKeyError("Gemini API key not configured")

        try:
            # Without a size Google sends 50 models and leaves the rest for a second page.
            resp = requests.get(f"{GEMINI_API_URL}?pageSize=1000", headers=self._key_header(), timeout=10)
        except (requests.ConnectionError, requests.Timeout):
            raise NetworkError("No connection to Google")
        if resp.status_code != 200:
            raise NetworkError(classify_google_error(resp.status_code, resp.text))

        models = [m["name"].replace("models/", "") for m in resp.json().get("models", []) if _reads_screens(m)]
        logger.info(f"Available Gemini models: {models}")
        return models

    async def verify_api_key(self) -> tuple:
        """Quick check that the API key works. Returns (success, error_message)."""
        import asyncio

        if not self._api_key:
            return False, "No API key configured"

        def _check():
            url = f"{GEMINI_API_URL}/{self._model}:generateContent"
            payload = {
                "contents": [{"parts": [{"text": "Reply with just the word: ok"}]}],
                "generationConfig": {"maxOutputTokens": 10}
            }
            try:
                resp = requests.post(url, json=payload, headers=self._key_header(), timeout=10)
                if resp.status_code == 200:
                    return True, ""
                return False, classify_google_error(resp.status_code, resp.text)
            except Exception as e:
                return False, str(e)

        return await asyncio.to_thread(_check)

    async def test_network(self) -> tuple:
        import asyncio

        if not self._api_key:
            return False, "API key required"

        def _probe():
            url = f"{GEMINI_API_URL}?pageSize=1"
            try:
                resp = requests.get(url, headers=self._key_header(), timeout=4)
            except (requests.ConnectionError, requests.Timeout):
                return False, "Network unreachable"
            except Exception as e:
                return False, f"Probe failed: {type(e).__name__}"
            if resp.status_code == 200:
                return True, ""
            return False, classify_google_error(resp.status_code, resp.text)

        return await asyncio.to_thread(_probe)
