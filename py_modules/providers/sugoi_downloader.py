# providers/sugoi_downloader.py
# Manages Sugoi V4 (ja->en) model download, storage, and lifecycle

from .hf_downloader import HFModelDownloader

SUGOI_HF_REPO = "JustFrederik/sugoi-v4-ja-en-ct2-int8"
# Pinned, because a newer upload would not match the SHA256 of the files.
SUGOI_HF_REVISION = "9ffcf92ce8a49fd04327d43350122ec2131db122"
SUGOI_MODEL_DIR_NAME = "sugoi-v4-ja-en"
SUGOI_REQUIRED_FILES = {
    "model.bin": "e75b33db4671deb21b3aae1adfcbb70949b433275ca83bdc68bca4859bc3f4b1",
    "config.json": "531f7f8d8bf8b73a1580b73c04b58bf134ac490284f4f7af6c20ad238499ae37",
    "source_vocabulary.txt": "0f10dd1eba401158c203459468a29b8366383d7d74e5e00a62bd5c545b821b51",
    "target_vocabulary.txt": "2eae29ae626fcdcf07bae16895612bffe8a7a5587a25e177a2147df32ad206d0",
    "spm.ja.nopretok.model": "1bff3529a8e0bd898f00707a4e36dc16540d84112cc8a4a14462c0099e4aab9d",
    "spm.en.nopretok.model": "183aad11f5fa48b21fdbbb7a97082d160b86cbcc4f9dc5e61d0eebd48390d36a",
}
SUGOI_APPROX_MB = 285


class SugoiDownloader(HFModelDownloader):
    """Manages the Sugoi V4 model download and storage"""

    def __init__(self, models_dir: str):
        super().__init__(
            models_dir,
            repo=SUGOI_HF_REPO,
            revision=SUGOI_HF_REVISION,
            model_dir_name=SUGOI_MODEL_DIR_NAME,
            required_files=SUGOI_REQUIRED_FILES,
            optional_files={},
            approx_mb=SUGOI_APPROX_MB,
            display_name="Sugoi",
        )
