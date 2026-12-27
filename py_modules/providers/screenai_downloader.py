# Fetches libchromescreenai.so + TFLite models from Google's CIPD server.
# Threading and progress shape mirror NLLBDownloader so the UI treats both alike.

import hashlib
import json
import logging
import os
import re
import shutil
import threading
import time
import zipfile
from datetime import datetime, timezone
from typing import Dict, Optional

logger = logging.getLogger(__name__)

# Linux CIPD build is x86_64-only; no arch suffix needed. Steam Deck fits.
CIPD_PACKAGE = "chromium/third_party/screen-ai/linux"
# Accepts a tag/ref or a 64-char SHA256 digest; "latest" tracks Chrome Stable.
CIPD_VERSION = "latest"
CIPD_HOST = "https://chrome-infra-packages.appspot.com"
PRPC_RESOLVE = f"{CIPD_HOST}/prpc/cipd.Repository/ResolveVersion"
PRPC_GET_URL = f"{CIPD_HOST}/prpc/cipd.Repository/GetInstanceURL"
PRPC_DESCRIBE = f"{CIPD_HOST}/prpc/cipd.Repository/DescribeInstance"

# pRPC responses are prefixed with )]}' to defeat JSON hijacking.
PRPC_PREFIX = b")]}'"

SCREENAI_DIR_NAME = "screen_ai"

# Shown in the UI before the real Content-Length is known.
APPROX_SIZE_MB = 92

# CIPD package nests everything under resources/ at the zip root.
RESOURCES_SUBDIR = "resources"
REQUIRED_FILES = (os.path.join(RESOURCES_SUBDIR, "libchromescreenai.so"),)

# Which CIPD instance is installed, so the update check compares digests instead of guessing from file times.
INSTANCE_FILE = ".instance.json"
UPDATE_CHECK_OK_S = 24 * 3600
UPDATE_CHECK_RETRY_S = 3600


class NoConnection(Exception):
    pass


class ScreenAIDownloader:
    """Handles fetching and managing the Chrome Screen AI library package."""

    def __init__(self, base_dir: str):
        # base_dir is the shared models/ folder; we extract into base_dir/screen_ai/.
        self._base_dir = base_dir
        self._target_dir = os.path.join(base_dir, SCREENAI_DIR_NAME)

        self._downloading = False
        self._download_progress = 0.0  # 0.0 - 1.0
        self._download_error: Optional[str] = None
        self._download_offline = False
        self._download_cancel = False
        self._downloaded_bytes = 0
        self._total_bytes = 0
        self._updating = False
        self._download_thread: Optional[threading.Thread] = None
        self.on_finished = None  # called from the download thread, also after a failure
        self._lock = threading.Lock()
        self._update_available = False
        self._update_check_running = False
        self._update_next_check = 0.0
        self._update_checked_at = 0.0
        self._update_size = 0
        self._latest_registered = ""
        self._latest_version = ""
        self._versions: Dict[str, str] = {}

        os.makedirs(base_dir, exist_ok=True)
        self._cleanup_partial()

    def _cleanup_partial(self):
        try:
            for item in os.listdir(self._base_dir):
                if item.endswith(".downloading") or item.endswith(".tmpzip"):
                    p = os.path.join(self._base_dir, item)
                    if os.path.isdir(p):
                        shutil.rmtree(p, ignore_errors=True)
                    elif os.path.isfile(p):
                        try:
                            os.remove(p)
                        except OSError:
                            pass
        except Exception as e:
            logger.error(f"ScreenAIDownloader: cleanup error: {e}")

    def get_target_dir(self) -> str:
        return self._target_dir

    def get_resources_dir(self) -> str:
        # The .so loads its TFLite models via paths relative to its own location,
        # so the provider must use this dir as model_dir.
        return os.path.join(self._target_dir, RESOURCES_SUBDIR)

    def is_installed(self) -> bool:
        if not os.path.isdir(self._target_dir):
            return False
        return all(
            os.path.exists(os.path.join(self._target_dir, f))
            for f in REQUIRED_FILES
        )

    def get_install_size(self) -> int:
        if not os.path.isdir(self._target_dir):
            return 0
        total = 0
        for root, _, files in os.walk(self._target_dir):
            for f in files:
                fp = os.path.join(root, f)
                if os.path.isfile(fp):
                    try:
                        total += os.path.getsize(fp)
                    except OSError:
                        pass
        return total

    def get_approx_size_mb(self) -> int:
        return APPROX_SIZE_MB

    def get_status(self) -> Dict:
        self.schedule_update_check()
        with self._lock:
            installed = self.is_installed()
            instance = self._installed_instance() if installed else {}
            return {
                "downloaded": installed,
                "size": self.get_install_size(),
                "approx_size_mb": APPROX_SIZE_MB,
                "downloading": self._downloading,
                "progress": self._download_progress,
                "error": self._download_error,
                "error_offline": self._download_offline,
                "updating": self._downloading and self._updating,
                "downloaded_bytes": self._downloaded_bytes,
                "total_bytes": self._total_bytes,
                "update_available": installed and self._update_available,
                "update_check_pending": self._update_check_running,
                "update_checked_at": self._update_checked_at,
                "update_size": self._update_size,
                "latest_build_date": self._latest_registered[:10],
                "latest_version": self._latest_version,
                "installed_build_date": self._installed_build_date(instance) if installed else "",
                "installed_version": instance.get("version") or self._versions.get(instance.get("hexDigest", ""), ""),
            }

    def _installed_build_date(self, instance: Dict) -> str:
        recorded = instance.get("registeredTs") or ""
        if recorded:
            return recorded[:10]
        # No record on older installs; the library's mtime is the install day, the closest thing we have.
        try:
            mtime = os.path.getmtime(os.path.join(self._target_dir, REQUIRED_FILES[0]))
            return datetime.fromtimestamp(mtime, timezone.utc).strftime("%Y-%m-%d")
        except OSError:
            return ""

    def schedule_update_check(self) -> None:
        with self._lock:
            if self._update_check_running or self._downloading or time.time() < self._update_next_check:
                return
            if not self.is_installed():
                return
            self._update_check_running = True
        threading.Thread(target=self._check_update, daemon=True).start()

    def _check_update(self) -> None:
        try:
            latest = self._resolve_latest_instance()
            installed = self._installed_instance()
            if installed.get("hexDigest"):
                available = installed["hexDigest"] != latest["hexDigest"]
            else:
                # Installs made before the record existed: zip extraction stamps files with the install time.
                so_mtime = os.path.getmtime(os.path.join(self._target_dir, REQUIRED_FILES[0]))
                available = self._parse_ts(latest["registeredTs"]) > so_mtime + 60
            size = 0
            if available:
                self._read_version(latest)
                if not installed.get("version"):
                    self._read_version(installed)
                size = self._read_package_size(latest)
            with self._lock:
                self._update_available = available
                self._update_size = size
                self._latest_registered = latest["registeredTs"]
                self._latest_version = self._versions.get(latest["hexDigest"], "")
                self._update_checked_at = time.time()
                self._update_next_check = time.time() + UPDATE_CHECK_OK_S
            logger.info(f"Screen AI update check: {'update available' if available else 'up to date'}, latest build {latest['registeredTs'][:10]}")
        except Exception as e:
            with self._lock:
                self._update_next_check = time.time() + UPDATE_CHECK_RETRY_S
            logger.debug(f"Screen AI update check failed: {e}")
        finally:
            with self._lock:
                self._update_check_running = False

    def _read_version(self, instance: Dict) -> str:
        digest = instance.get("hexDigest")
        if digest and digest not in self._versions:
            try:
                described = self._prpc_post(PRPC_DESCRIBE, {
                    "package": CIPD_PACKAGE,
                    "instance": {"hashAlgo": instance["hashAlgo"], "hexDigest": digest},
                    "describeTags": True,
                })
                self._versions[digest] = next(t["value"] for t in described.get("tags") or [] if t.get("key") == "version")
            except Exception as e:
                logger.debug(f"Screen AI build has no readable version: {e}")
        return self._versions.get(digest, "")

    def _read_package_size(self, instance: Dict) -> int:
        import requests
        try:
            with requests.get(self._sign_url(instance), headers={"Range": "bytes=0-0"}, stream=True, timeout=30) as resp:
                return int(resp.headers["Content-Range"].rsplit("/", 1)[1])
        except Exception as e:
            logger.debug(f"Screen AI package size is unknown: {e}")
            return 0

    def _installed_instance(self) -> Dict:
        try:
            with open(os.path.join(self._target_dir, INSTANCE_FILE), "r", encoding="utf-8") as f:
                data = json.load(f)
            return data if isinstance(data, dict) else {}
        except (OSError, ValueError):
            return {}

    @staticmethod
    def _parse_ts(ts: str) -> float:
        # CIPD sends RFC 3339 with up to nine fraction digits, which fromisoformat on 3.11 rejects.
        try:
            return datetime.strptime(ts[:19], "%Y-%m-%dT%H:%M:%S").replace(tzinfo=timezone.utc).timestamp()
        except (TypeError, ValueError):
            return 0.0

    def is_downloading(self) -> bool:
        return self._downloading

    def start_download(self) -> bool:
        with self._lock:
            if self._downloading:
                return False
            self._downloading = True
            self._download_progress = 0.0
            self._download_error = None
            self._download_offline = False
            self._download_cancel = False
            self._downloaded_bytes = 0
            self._total_bytes = 0
            self._updating = self.is_installed()

        self._download_thread = threading.Thread(
            target=self._run_download, daemon=True
        )
        self._download_thread.start()
        return True

    def cancel_download(self):
        with self._lock:
            self._download_cancel = True

    def clear_error(self):
        with self._lock:
            self._download_error = None
            self._download_offline = False

    def delete(self) -> bool:
        # An update still on its way would bring the files back.
        self.cancel_download()
        if os.path.isdir(self._target_dir):
            try:
                shutil.rmtree(self._target_dir)
                logger.info("ScreenAIDownloader: deleted Screen AI files")
                return True
            except Exception as e:
                logger.error(f"ScreenAIDownloader: delete failed: {e}")
                return False
        return True

    def _prpc_post(self, url: str, payload: dict) -> dict:
        import requests
        try:
            resp = requests.post(
                url,
                data=json.dumps(payload),
                headers={
                    "Content-Type": "application/json",
                    "Accept": "application/json",
                },
                timeout=30,
            )
        except requests.ConnectionError:
            raise NoConnection("Cannot reach the remote resource. Check internet connection.")
        except requests.Timeout:
            raise NoConnection("Connection timed out. Check internet connection.")
        if resp.status_code != 200:
            raise Exception(f"pRPC HTTP {resp.status_code}: {resp.text[:200]}")
        body = resp.content
        if body.startswith(PRPC_PREFIX):
            body = body[len(PRPC_PREFIX):]
        return json.loads(body.decode("utf-8"))

    def _resolve_latest_instance(self) -> Dict:
        resolved = self._prpc_post(PRPC_RESOLVE, {
            "package": CIPD_PACKAGE,
            "version": CIPD_VERSION,
        })
        instance = dict(resolved.get("instance") or {})
        if not instance.get("hashAlgo") or not instance.get("hexDigest"):
            raise Exception(f"CIPD resolve returned no instance: {resolved}")
        instance["registeredTs"] = resolved.get("registeredTs") or ""
        return instance

    def _resolve_signed_url(self):
        # ResolveVersion only takes tags/refs; if CIPD_VERSION is already
        # a 64-char hex digest, skip the resolve step.
        if re.fullmatch(r"[0-9a-f]{64}", CIPD_VERSION):
            instance = {"hashAlgo": "SHA256", "hexDigest": CIPD_VERSION, "registeredTs": ""}
        else:
            instance = self._resolve_latest_instance()
        return self._sign_url(instance), instance

    def _sign_url(self, instance: Dict) -> str:
        url_resp = self._prpc_post(PRPC_GET_URL, {
            "package": CIPD_PACKAGE,
            "instance": {"hashAlgo": instance["hashAlgo"], "hexDigest": instance["hexDigest"]},
        })
        signed = url_resp.get("signedUrl")
        if not signed:
            raise Exception(f"CIPD GetInstanceURL returned no URL: {url_resp}")
        return signed

    def _run_download(self):
        try:
            self._download()
        finally:
            if self.on_finished:
                self.on_finished()

    def _download(self):
        import requests

        zip_path = os.path.join(self._base_dir, f"{SCREENAI_DIR_NAME}.tmpzip")
        staging_dir = os.path.join(
            self._base_dir, f"{SCREENAI_DIR_NAME}.downloading"
        )

        try:
            signed_url, instance = self._resolve_signed_url()
            version = self._read_version(instance)
            with self._lock:
                self._latest_version = version
                self._latest_registered = instance.get("registeredTs", "")

            if self._download_cancel:
                raise Exception("Download cancelled")

            try:
                resp = requests.get(signed_url, stream=True, timeout=60)
            except requests.ConnectionError:
                raise NoConnection("Cannot reach the remote resource. Check internet connection.")
            except requests.Timeout:
                raise NoConnection("Connection timed out. Check internet connection.")

            if resp.status_code != 200:
                raise Exception(f"HTTP {resp.status_code} fetching package")

            total = int(resp.headers.get("content-length") or 0)
            downloaded = 0
            # CIPD names a build by the hash of its zip.
            digest = hashlib.new(instance["hashAlgo"])
            with self._lock:
                self._total_bytes = total

            try:
                with open(zip_path, "wb") as f:
                    for chunk in resp.iter_content(chunk_size=1024 * 256):
                        if self._download_cancel:
                            raise Exception("Download cancelled")
                        if not chunk:
                            continue
                        f.write(chunk)
                        digest.update(chunk)
                        downloaded += len(chunk)
                        if total > 0:
                            with self._lock:
                                self._downloaded_bytes = downloaded
                                # Cap at 95% so the bar isn't pinned during unzip.
                                self._download_progress = min(
                                    0.95, downloaded / total * 0.95
                                )
            except requests.RequestException:
                raise NoConnection("The connection was lost. Check internet connection.")

            if self._download_cancel:
                raise Exception("Download cancelled")

            if digest.hexdigest() != instance["hexDigest"]:
                raise Exception(f"The downloaded file is damaged. The package has {instance['hashAlgo']} {digest.hexdigest()}")

            if os.path.exists(staging_dir):
                shutil.rmtree(staging_dir, ignore_errors=True)
            os.makedirs(staging_dir, exist_ok=True)

            try:
                with zipfile.ZipFile(zip_path, "r") as zf:
                    zf.extractall(staging_dir)
            except zipfile.BadZipFile:
                raise Exception("Downloaded package is not a valid zip")

            # Drop the .cipdpkg manifest dir; not needed at runtime.
            cipd_meta = os.path.join(staging_dir, ".cipdpkg")
            if os.path.isdir(cipd_meta):
                shutil.rmtree(cipd_meta, ignore_errors=True)

            for req in REQUIRED_FILES:
                if not os.path.exists(os.path.join(staging_dir, req)):
                    raise Exception(f"Missing required file after extract: {req}")

            so_path = os.path.join(staging_dir, RESOURCES_SUBDIR, "libchromescreenai.so")
            if os.path.exists(so_path):
                try:
                    os.chmod(so_path, 0o755)
                except OSError:
                    pass

            try:
                with open(os.path.join(staging_dir, INSTANCE_FILE), "w", encoding="utf-8") as f:
                    json.dump({
                        "hashAlgo": instance["hashAlgo"],
                        "hexDigest": instance["hexDigest"],
                        "registeredTs": instance.get("registeredTs", ""),
                        "version": version,
                        "installedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                    }, f)
            except OSError as e:
                logger.warning(f"ScreenAIDownloader: could not record the installed instance: {e}")

            if self._download_cancel:
                raise Exception("Download cancelled")

            # Moved aside first, so a poll in between never finds the engine missing.
            old_dir = f"{self._target_dir}.old.downloading"
            shutil.rmtree(old_dir, ignore_errors=True)
            if os.path.exists(self._target_dir):
                os.rename(self._target_dir, old_dir)
            os.rename(staging_dir, self._target_dir)
            shutil.rmtree(old_dir, ignore_errors=True)

            try:
                os.remove(zip_path)
            except OSError:
                pass

            with self._lock:
                self._download_progress = 1.0
                self._downloading = False
                self._update_available = False
                self._update_checked_at = time.time()
                self._update_next_check = time.time() + UPDATE_CHECK_OK_S

            logger.info("Chrome Screen AI files downloaded successfully")

        except Exception as e:
            for p in (zip_path, staging_dir):
                if os.path.isdir(p):
                    shutil.rmtree(p, ignore_errors=True)
                elif os.path.isfile(p):
                    try:
                        os.remove(p)
                    except OSError:
                        pass

            with self._lock:
                self._download_error = str(e)
                self._download_offline = isinstance(e, NoConnection)
                self._downloading = False

            logger.error(f"Chrome Screen AI download failed: {e}")
