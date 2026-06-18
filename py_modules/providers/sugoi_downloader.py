# providers/sugoi_downloader.py
# Manages Sugoi V4 (ja->en) model download, storage, and lifecycle

from .hf_downloader import HFModelDownloader

SUGOI_HF_REPO = "JustFrederik/sugoi-v4-ja-en-ct2-int8"
SUGOI_MODEL_DIR_NAME = "sugoi-v4-ja-en"
SUGOI_REQUIRED_FILES = [
    "model.bin",
    "config.json",
    "source_vocabulary.txt",
    "target_vocabulary.txt",
    "spm.ja.nopretok.model",
    "spm.en.nopretok.model",
]
SUGOI_APPROX_MB = 285


class SugoiDownloader(HFModelDownloader):
    """Manages the Sugoi V4 model download and storage"""

    def __init__(self, models_dir: str):
        super().__init__(
            models_dir,
            repo=SUGOI_HF_REPO,
            model_dir_name=SUGOI_MODEL_DIR_NAME,
            required_files=SUGOI_REQUIRED_FILES,
            optional_files=[],
            approx_mb=SUGOI_APPROX_MB,
            display_name="Sugoi",
        )
