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

REQUIRED_MODEL_FILES = {
    "model.bin": "72d7533dc7a0e8f10f19a650d4e90faf9cbfa899db5411ad124bd5802bd91263",
    "sentencepiece.bpe.model": "14bb8dfb35c0ffdea7bc01e56cea38b9e3d5efcdcb9c251d6b40538e1aab555a",
    "config.json": "0c2f6fa2057c7264d052fb4a62ba3476eeae70487acddfa8e779a53a00cbf44c",
    "shared_vocabulary.txt": "a132a83330f45514c2476eb81d1d69b3c41762264d16ce0a7ea982e5d6c728e5",
}
OPTIONAL_MODEL_FILES = {
    "tokenizer_config.json": "d1aa8c3697d3e35674f97b5b7e9c99d22b010f528e80140257d97316be90d044",
    "special_tokens_map.json": "992bd4ed610d644d6823081937bcc91bb8878dd556cea4ae5327f2480361330e",
}

HF_REPO = "JustFrederik/nllb-200-distilled-1.3B-ct2-int8"
# Pinned, because a newer upload would not match the SHA256 of the files.
HF_REVISION = "30c36268408177b0fce2bfcfa205d877accd327d"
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
            revision=HF_REVISION,
            model_dir_name=MODEL_DIR_NAME,
            required_files=REQUIRED_MODEL_FILES,
            optional_files=OPTIONAL_MODEL_FILES,
            approx_mb=MODEL_APPROX_MB,
            display_name="NLLB",
            legacy_dirs=tuple(LEGACY_MODEL_DIRS),
        )

    def get_nllb_lang_code(self, plugin_code: str) -> Optional[str]:
        return NLLB_LANG_MAP.get(plugin_code)
