# providers/google_ocr.py
# Google Cloud Vision OCR provider

import asyncio
import base64
import logging
import re
import struct
from typing import List, Optional, Tuple

import requests

from .base import OCRProvider, ProviderType, TextRegion, NetworkError, ApiKeyError, RateLimitError, classify_google_error, google_post
from .line_tilt import ends_apart, may_be_tilted, turned_box, upright_rect

logger = logging.getLogger(__name__)

# Scripts written without spaces between words: Thai, Lao, Myanmar, Khmer, kana, Han and full-width forms.
_UNSPACED_RANGES = ((0x0E00, 0x0EFF), (0x1000, 0x109F), (0x1780, 0x17FF), (0x2E80, 0x9FFF), (0xF900, 0xFAFF), (0xFF00, 0xFFEF))


_LIST_ITEM = re.compile(r'(?:\d{1,2}[.)]|[•●▪■◆▶►➤·*])\s')


def _unspaced(ch: str) -> bool:
    code = ord(ch)
    return any(lo <= code <= hi for lo, hi in _UNSPACED_RANGES)


class GoogleVisionProvider(OCRProvider):
    """OCR provider using Google Cloud Vision API."""

    SUPPORTED_LANGUAGES = [
        'auto', 'en', 'ja', 'zh-CN', 'zh-TW', 'ko', 'de', 'fr', 'es', 'it',
        'pt', 'ru', 'ar', 'nl', 'no', 'pl', 'tr', 'uk', 'hi', 'el', 'th', 'vi', 'fi', 'id', 'ro', 'bg', 'hr',
        'cs', 'hu', 'sv', 'da'
    ]

    def __init__(self, api_key: str = ""):
        """Initialize the Google Vision provider."""
        self._api_key = api_key
        self._endpoint = "https://vision.googleapis.com/v1/images:annotate"
        logger.debug("GoogleVisionProvider initialized")

    def set_api_key(self, api_key: str) -> None:
        """Update the API key."""
        self._api_key = api_key

    @property
    def name(self) -> str:
        return "Google Cloud Vision"

    @property
    def provider_type(self) -> ProviderType:
        return ProviderType.GOOGLE

    def is_available(self, language: str = "auto") -> bool:
        """Check if OCR is available."""
        return bool(self._api_key) and language in self.SUPPORTED_LANGUAGES

    def get_supported_languages(self) -> List[str]:
        """Return list of supported language codes."""
        return self.SUPPORTED_LANGUAGES.copy()

    async def recognize(self, image_data: bytes, language: str = "auto") -> List[TextRegion]:
        """
        Perform OCR using Google Cloud Vision API.

        Args:
            image_data: Raw image bytes
            language: Language hint (not used by Google Vision, it auto-detects)

        Returns:
            List of TextRegion objects
        """
        if not self._api_key:
            logger.error("Google Vision API key not configured")
            return []

        try:
            # Encode image to base64
            image_base64 = base64.b64encode(image_data).decode('utf-8')

            # Get image dimensions from PNG header (bytes 16-23)
            if image_data[1:4] == b'PNG':
                img_width, img_height = struct.unpack('>II', image_data[16:24])
            else:
                img_width, img_height = 0, 0
            logger.debug(f"Image dimensions: {img_width}x{img_height}")

            # Prepare request
            url = f"{self._endpoint}?key={self._api_key}"
            request_data = {
                "requests": [{
                    "image": {"content": image_base64},
                    "features": [{
                        "type": "DOCUMENT_TEXT_DETECTION",
                        "maxResults": 50
                    }]
                }]
            }

            # Make API call in thread pool
            def do_request():
                return google_post(url, request_data)

            logger.debug("Sending request to Google Cloud Vision API")
            response = await asyncio.to_thread(do_request)

            if response.status_code != 200:
                logger.error(f"Google Vision API error: {response.status_code}")
                logger.error(f"Response: {response.text[:500]}")
                reason = classify_google_error(response.status_code, response.text)
                if reason in (
                    "Invalid API key",
                    "API not enabled in Cloud project",
                    "Billing not enabled",
                    "Access blocked (key restriction)",
                ):
                    raise ApiKeyError(reason)
                if reason == "Rate limited":
                    raise RateLimitError(reason)
                return []

            result = response.json()
            return self._parse_response(result)

        except (ApiKeyError, RateLimitError):
            raise
        except requests.exceptions.ConnectionError as e:
            logger.error(f"Google Vision connection error: {e}")
            raise NetworkError("No internet connection") from e
        except requests.exceptions.Timeout as e:
            logger.error(f"Google Vision timeout error: {e}")
            raise NetworkError("Connection timed out") from e
        except Exception as e:
            logger.error(f"Google Vision OCR error: {e}")
            return []

    async def test_network(self) -> tuple:
        if not self._api_key:
            return False, "API key required"

        def _probe():
            url = f"{self._endpoint}?key={self._api_key}"
            try:
                resp = requests.post(url, json={"requests": []}, timeout=4)
            except (requests.ConnectionError, requests.Timeout):
                return False, "Network unreachable"
            except Exception as e:
                return False, f"Probe failed: {type(e).__name__}"
            if resp.status_code == 200:
                return True, ""
            reason = classify_google_error(resp.status_code, resp.text)
            if resp.status_code == 400 and reason == "API error (400)":
                return True, ""
            return False, reason

        return await asyncio.to_thread(_probe)

    def _parse_response(self, result: dict) -> List[TextRegion]:
        """Parse Google Vision API response into TextRegion objects."""
        text_regions = []

        try:
            if 'responses' not in result or not result['responses']:
                logger.warning("No responses in API result")
                return []

            response = result['responses'][0]
            full_text_annotation = response.get('fullTextAnnotation', {})
            pages = full_text_annotation.get('pages', [])

            if pages:
                # Extract blocks from the first page
                blocks = pages[0].get('blocks', [])
                logger.debug(f"Found {len(blocks)} text blocks")

                for block_idx, block in enumerate(blocks):
                    paragraphs = block.get('paragraphs', [])
                    for para_idx, paragraph in enumerate(paragraphs):
                        region = self._parse_paragraph(paragraph, block_idx, para_idx)
                        if region:
                            text_regions.append(region)
            else:
                # Fallback to text annotations
                text_annotations = response.get('textAnnotations', [])
                logger.debug(f"Using {len(text_annotations)} text annotations")

                for idx, annotation in enumerate(text_annotations[1:], 1):
                    region = self._parse_annotation(annotation, idx)
                    if region:
                        text_regions.append(region)

        except Exception as e:
            logger.error(f"Error parsing Google Vision response: {e}")

        logger.debug(f"Extracted {len(text_regions)} text regions")
        return text_regions

    def _parse_paragraph(self, paragraph: dict, block_idx: int, para_idx: int) -> TextRegion:
        """Parse a paragraph from the response."""
        try:
            confidence = paragraph.get('confidence', 0.0)
            vertices = paragraph.get('boundingBox', {}).get('vertices', [])

            if not vertices or len(vertices) < 4:
                return None

            x_coords = [v.get('x', 0) for v in vertices if 'x' in v]
            y_coords = [v.get('y', 0) for v in vertices if 'y' in v]

            if not x_coords or not y_coords:
                return None

            para_text, line_count = self._paragraph_text(paragraph)
            if not para_text:
                return None

            # Determine if dialog
            is_dialog = len(para_text) > 15 or any(p in para_text for p in '.?!,:;"')

            region = TextRegion(
                text=para_text,
                rect={
                    "left": min(x_coords),
                    "top": min(y_coords),
                    "right": max(x_coords),
                    "bottom": max(y_coords)
                },
                confidence=confidence,
                is_dialog=is_dialog,
                line_count=line_count,
                line_height=self._line_height(paragraph)
            )
            self._lay_on_slope(region, paragraph)
            return region
        except Exception as e:
            logger.debug(f"Error parsing paragraph {block_idx}_{para_idx}: {e}")
            return None

    @staticmethod
    def _lay_on_slope(region: TextRegion, paragraph: dict) -> None:
        """Gives a tilted paragraph its own box and angle, while a level one stays as it is."""
        def corners(part):
            return [(v.get('x', 0), v.get('y', 0)) for v in part.get('boundingBox', {}).get('vertices', [])]

        around = corners(paragraph)
        if len(around) != 4:
            return
        cx, cy, width, height, angle = turned_box(around)
        rows = sorted(turned_box(c)[3] for c in map(corners, paragraph.get('words', [])) if len(c) == 4)
        row = rows[min(len(rows) - 1, len(rows) * 3 // 4)] if rows else height
        if not may_be_tilted(region.text, width, row, angle) or not ends_apart(width, angle):
            return
        region.upright_height = region.rect["bottom"] - region.rect["top"]
        region.rect = upright_rect(cx, cy, width, height)
        region.angle = round(angle, 1)
        region.line_height = int(round(row))

    @staticmethod
    def _line_height(paragraph: dict) -> Optional[int]:
        """Height of the paragraph's letters: its taller words, since short ones have no ascenders."""
        heights = []
        for word in paragraph.get('words', []):
            ys = [v.get('y', 0) for v in word.get('boundingBox', {}).get('vertices', [])]
            if len(ys) >= 4 and max(ys) > min(ys):
                heights.append(max(ys) - min(ys))
        if not heights:
            return None
        heights.sort()
        return heights[min(len(heights) - 1, len(heights) * 3 // 4)]

    @staticmethod
    def _paragraph_text(paragraph: dict) -> Tuple[str, int]:
        """Text of a paragraph as one line, spaced the way Vision saw it, and how many screen lines it took."""
        parts: List[str] = []
        lines = 1
        for word in paragraph.get('words', []):
            for symbol in word.get('symbols', []):
                text = symbol.get('text', '')
                if not text:
                    continue
                brk = (symbol.get('property') or {}).get('detectedBreak') or {}
                kind = brk.get('type')
                gap = ''
                if kind in ('SPACE', 'SURE_SPACE'):
                    gap = ' '
                elif kind in ('EOL_SURE_SPACE', 'LINE_BREAK'):
                    gap = '\n'
                elif kind == 'HYPHEN':
                    gap = '\r'
                if brk.get('isPrefix'):
                    parts.append(gap)
                    parts.append(text)
                else:
                    parts.append(text)
                    parts.append(gap)
        raw = ''.join(parts).strip()
        listed = bool(_LIST_ITEM.match(raw))
        out: List[str] = []
        for i, ch in enumerate(raw):
            if ch == '\r':
                lines += 1
                continue
            if ch == '\n':
                lines += 1
                prev, nxt = raw[i - 1], raw[i + 1]
                if listed and _LIST_ITEM.match(raw, i + 1):
                    # The next choice of a numbered or bulleted list stays on its own line.
                    out.append('\n')
                else:
                    # Scripts written without spaces wrap between any two characters.
                    out.append('' if _unspaced(prev) and _unspaced(nxt) else ' ')
                continue
            out.append(ch)
        return ''.join(out).strip(), lines

    def _parse_annotation(self, annotation: dict, idx: int) -> TextRegion:
        """Parse a text annotation from the response."""
        try:
            text = annotation.get('description', '')
            vertices = annotation.get('boundingPoly', {}).get('vertices', [])

            if not text or not vertices or len(vertices) < 4:
                return None

            x_coords = [v.get('x', 0) for v in vertices if 'x' in v]
            y_coords = [v.get('y', 0) for v in vertices if 'y' in v]

            if not x_coords or not y_coords:
                return None

            is_dialog = len(text) > 15 or any(p in text for p in '.?!,:;"')

            return TextRegion(
                text=text,
                rect={
                    "left": min(x_coords),
                    "top": min(y_coords),
                    "right": max(x_coords),
                    "bottom": max(y_coords)
                },
                confidence=0.8,  # Default confidence for annotations
                is_dialog=is_dialog
            )
        except Exception as e:
            logger.debug(f"Error parsing annotation {idx}: {e}")
            return None
