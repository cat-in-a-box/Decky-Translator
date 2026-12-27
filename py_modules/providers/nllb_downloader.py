# providers/nllb_downloader.py
# Manages NLLB-200 model download, storage, and lifecycle

from typing import Optional

from .hf_downloader import HFModelDownloader

# Map plugin language codes to NLLB-200 language codes
NLLB_LANG_MAP = {
    "en": "eng_Latn",
    "ja": "jpn_Jpan",
    "zh-CN": "zho_Hans",
    "zh-TW": "zho_Hant",
    "ko": "kor_Hang",
    "de": "deu_Latn",
    "fr": "fra_Latn",
    "es": "spa_Latn",
    "it": "ita_Latn",
    "pt": "por_Latn",
    "ru": "rus_Cyrl",
    "ar": "arb_Arab",
    "he": "heb_Hebr",
    "nl": "nld_Latn",
    "no": "nob_Latn",  # Norwegian Bokmål
    "pl": "pol_Latn",
    "tr": "tur_Latn",
    "uk": "ukr_Cyrl",
    "el": "ell_Grek",
    "fi": "fin_Latn",
    "th": "tha_Thai",
    "vi": "vie_Latn",
    "ro": "ron_Latn",
    "bg": "bul_Cyrl",
    "hi": "hin_Deva",
    "id": "ind_Latn",
    "hr": "hrv_Latn",
    "bs": "bos_Latn",
    "cs": "ces_Latn",
    "hu": "hun_Latn",
    "sv": "swe_Latn",
    "da": "dan_Latn",
}

REQUIRED_MODEL_FILES = ["model.bin", "sentencepiece.bpe.model", "config.json", "shared_vocabulary.txt"]
OPTIONAL_MODEL_FILES = ["tokenizer_config.json", "special_tokens_map.json"]

HF_REPO = "JustFrederik/nllb-200-distilled-1.3B-ct2-int8"
MODEL_DIR_NAME = "nllb-200-distilled-1.3B"
MODEL_APPROX_MB = 1410

# Old model dirs cleaned up on startup - safeguard for future
LEGACY_MODEL_DIRS = ["nllb-200-distilled-600M"]


class NLLBDownloader(HFModelDownloader):
    """Manages the single NLLB model download and storage."""

    def __init__(self, models_dir: str):
        super().__init__(
            models_dir,
            repo=HF_REPO,
            model_dir_name=MODEL_DIR_NAME,
            required_files=REQUIRED_MODEL_FILES,
            optional_files=OPTIONAL_MODEL_FILES,
            approx_mb=MODEL_APPROX_MB,
            display_name="NLLB",
            legacy_dirs=tuple(LEGACY_MODEL_DIRS),
        )

    def get_nllb_lang_code(self, plugin_code: str) -> Optional[str]:
        return NLLB_LANG_MAP.get(plugin_code)
