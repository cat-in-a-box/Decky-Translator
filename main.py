# main.py
import asyncio
from asyncio.subprocess import PIPE
import os
import sys
import traceback
import subprocess
import signal
import pwd
import time
from datetime import datetime
from pathlib import Path
import logging
import re
import json
import base64
import hashlib
import zlib
import tarfile
import shutil
import glob
from urllib.parse import urlparse, unquote

# IMPORTANT: Set up plugin directory FIRST
PLUGIN_DIR = os.path.dirname(os.path.abspath(__file__))
if PLUGIN_DIR not in sys.path:
    sys.path.insert(0, PLUGIN_DIR)

# Auto-extract dependencies archive if needed (for Decky Store installs)
# This must happen BEFORE importing third-party libraries
BIN_DIR = os.path.join(PLUGIN_DIR, "bin")
DEPENDENCIES_ARCHIVE = os.path.join(BIN_DIR, "plugin-dependencies.tar.gz")
EXTRACTION_MARKER = os.path.join(BIN_DIR, ".dependencies-extracted")
BIN_PY_MODULES_DIR = os.path.join(BIN_DIR, "py_modules")
BIN_RAPIDOCR_DIR = os.path.join(BIN_DIR, "rapidocr")
BIN_PYTHON_DIR = os.path.join(BIN_DIR, "python313")

def _should_extract_dependencies():
    """Check if dependencies archive needs to be extracted."""
    if not os.path.exists(DEPENDENCIES_ARCHIVE):
        return False  # No dependencies archive to extract

    # Check if extraction marker exists
    if not os.path.exists(EXTRACTION_MARKER):
        return True  # Never extracted successfully

    # Check if dependencies were updated (archive is newer than marker)
    archive_mtime = os.path.getmtime(DEPENDENCIES_ARCHIVE)
    marker_mtime = os.path.getmtime(EXTRACTION_MARKER)
    if archive_mtime > marker_mtime:
        return True  # Dependencies were updated, need to re-extract

    # Check if all expected directories exist (partial extraction detection)
    if not all(os.path.exists(d) for d in [BIN_PY_MODULES_DIR, BIN_RAPIDOCR_DIR, BIN_PYTHON_DIR]):
        return True  # Some directories missing, need to re-extract

    return False  # Already extracted and up-to-date

if _should_extract_dependencies():
    try:
        print(f"[Decky Translator] Extracting dependencies from {DEPENDENCIES_ARCHIVE}...")
        with tarfile.open(DEPENDENCIES_ARCHIVE, "r:gz") as tar:
            tar.extractall(path=BIN_DIR)
        # Create marker file to indicate successful extraction
        with open(EXTRACTION_MARKER, "w") as f:
            f.write(f"Extracted at {datetime.now().isoformat()}\n")
        print(f"[Decky Translator] Dependencies extracted successfully")
    except Exception as e:
        print(f"[Decky Translator] Failed to extract dependencies: {e}")
        # Remove marker if it exists, so we retry next time
        if os.path.exists(EXTRACTION_MARKER):
            os.remove(EXTRACTION_MARKER)

# rapidocr 3 checks this dir exists at init time
_RAPIDOCR_MODELS_PLACEHOLDER = os.path.join(BIN_PY_MODULES_DIR, "rapidocr", "models")
if os.path.isdir(os.path.dirname(_RAPIDOCR_MODELS_PLACEHOLDER)):
    os.makedirs(_RAPIDOCR_MODELS_PLACEHOLDER, exist_ok=True)

# Add py_modules to path
# Root py_modules always needed (contains providers/ source code)
# bin/py_modules needed for store installs (pip packages from remote_binary)
ROOT_PY_MODULES_DIR = os.path.join(PLUGIN_DIR, "py_modules")

if ROOT_PY_MODULES_DIR not in sys.path:
    sys.path.insert(0, ROOT_PY_MODULES_DIR)

if os.path.exists(BIN_PY_MODULES_DIR) and BIN_PY_MODULES_DIR not in sys.path:
    sys.path.insert(0, BIN_PY_MODULES_DIR)

# Now import third-party libraries (after sys.path is configured)
import decky_plugin
import urllib3
import requests

# Import provider system
from providers import ProviderManager, TextRegion, NetworkError, ApiKeyError, RateLimitError, ModelGoneError
from providers.capture_provider import GAMESCOPE_SOURCE, find_runtime_dir, system_binary_env
from providers.gemini_vision import DEFAULT_MODEL as GEMINI_DEFAULT_MODEL, REPLACED_MODELS as GEMINI_REPLACED_MODELS, model_after as gemini_model_after
from providers.translation_cache import TranslationCache, PROVIDER_TIERS, normalize
from providers.translation_postprocess import split_units, assemble, asked_text, finalize, marked_text, marked_words, settle, usable_shorter
from providers.ocr_text_filter import worth_translating, off_script
from providers.dictionary import Dictionary

_processing_lock = False

# Live-loop motion gate, on a 16x16 grid of block-mean luminances (0-255 each).
_BLOCK_DELTA = 10
# Single-block churn is usually a HUD counter or blinking cursor, not real content change.
_MIN_CHANGED_BLOCKS = 2
# How much longer than the translation itself a label waits for the place of its coloured words. Live mode asks for late ones afterwards.
INK_WORDS_WAIT_S = 1.5
INK_WORDS_WAIT_LIVE_S = 0.2
# Consecutive stable quick ticks after motion before 'settled' lets OCR fire.
_SETTLE_TICKS = 2

SENSITIVE_SETTING_KEYS = {
    "google_api_key",
    "google_vision_api_key",
    "google_translate_api_key",
    "gemini_api_key",
}


def _mask_secret(value):
    if not isinstance(value, str) or not value:
        return value
    if len(value) <= 4:
        return "****"
    return "*" * (len(value) - 4) + value[-4:]


def _mask_for_log(key, value):
    return _mask_secret(value) if key in SENSITIVE_SETTING_KEYS else value


_API_KEY_JUNK_RE = re.compile(r"[\s\u200b\u200c\u200d\u2060\ufeff]+")


def _clean_api_key(value):
    if not isinstance(value, str):
        return value
    return _API_KEY_JUNK_RE.sub("", value)


_URL_KEY_RE = re.compile(r"\bkey=([A-Za-z0-9_\-]{16,})")


def _redact_url_keys(text):
    return _URL_KEY_RE.sub(lambda m: f"key={_mask_secret(m.group(1))}", text)


class UrlKeyRedactFilter(logging.Filter):
    def filter(self, record):
        try:
            if isinstance(record.msg, str) and "key=" in record.msg:
                record.msg = _redact_url_keys(record.msg)
            if record.args:
                if isinstance(record.args, dict):
                    record.args = {
                        k: _redact_url_keys(v) if isinstance(v, str) and "key=" in v else v
                        for k, v in record.args.items()
                    }
                else:
                    record.args = tuple(
                        _redact_url_keys(a) if isinstance(a, str) and "key=" in a else a
                        for a in record.args
                    )
        except Exception:
            pass
        return True


_url_redact_filter = UrlKeyRedactFilter()


# Get environment variable
settingsDir = os.environ.get("DECKY_PLUGIN_SETTINGS_DIR", "/home/deck/homebrew/settings")

# Set up logging
logger = decky_plugin.logger

# Make sure we use the right paths
DECKY_PLUGIN_DIR = os.environ.get("DECKY_PLUGIN_DIR", decky_plugin.DECKY_PLUGIN_DIR)
DECKY_PLUGIN_LOG_DIR = os.environ.get("DECKY_PLUGIN_LOG_DIR", decky_plugin.DECKY_PLUGIN_LOG_DIR)
DECKY_HOME = os.environ.get("DECKY_HOME", decky_plugin.DECKY_HOME or "/home/deck")

# Set up paths
DEPSPATH = Path(DECKY_PLUGIN_DIR) / "bin"
if not DEPSPATH.exists():
    DEPSPATH = Path(DECKY_PLUGIN_DIR) / "backend/out"
GSTPLUGINSPATH = DEPSPATH / "gstreamer-1.0"

# Log configured paths for debugging
logger.debug(f"DECKY_PLUGIN_DIR: {DECKY_PLUGIN_DIR}")
logger.debug(f"DECKY_PLUGIN_LOG_DIR: {DECKY_PLUGIN_LOG_DIR}")
logger.debug(f"DECKY_HOME: {DECKY_HOME}")
logger.debug(f"Dependencies path: {DEPSPATH}")
logger.debug(f"GStreamer plugins path: {GSTPLUGINSPATH}")

# Ensure log directory exists
os.makedirs(DECKY_PLUGIN_LOG_DIR, exist_ok=True)

# Set up log files
std_out_file_path = Path(DECKY_PLUGIN_LOG_DIR) / "decky-translator-std-out.log"
std_out_file = open(std_out_file_path, "w")
std_err_file = open(Path(DECKY_PLUGIN_LOG_DIR) / "decky-translator-std-err.log", "w")
logger.debug(f"Standard output logs: {std_out_file_path}")

# Set up file logging
from logging.handlers import TimedRotatingFileHandler

log_file = Path(DECKY_PLUGIN_LOG_DIR) / "decky-translator.log"
log_file_handler = TimedRotatingFileHandler(log_file, when="midnight", backupCount=2)
log_file_handler.setFormatter(logging.Formatter("%(asctime)s - %(levelname)s - %(message)s"))
log_file_handler.addFilter(_url_redact_filter)
logger.handlers.clear()
logger.addHandler(log_file_handler)
logger.setLevel(logging.INFO)
logging.getLogger("urllib3").addFilter(_url_redact_filter)
logger.info(f"Configured rotating log file: {log_file}")

try:
    with open(os.path.join(PLUGIN_DIR, "package.json")) as _pkg:
        _plugin_version = json.load(_pkg).get("version", "unknown")
except Exception as _e:
    _plugin_version = "unknown"
logger.info(f"Decky Translator v{_plugin_version} starting")


import threading
import fcntl
import struct
import select


def _hidraw_ids(name):
    """(vendor, product) of a hidraw node, (0, 0) when they cannot be read."""
    try:
        with open(f'/sys/class/hidraw/{name}/device/uevent') as f:
            for line in f:
                if line.startswith('HID_ID='):
                    _bus, vid, pid = line.strip().split('=', 1)[1].split(':')
                    return int(vid, 16), int(pid, 16)
    except (OSError, ValueError) as e:
        logger.debug(f"Cannot read uevent for {name}: {e}")
    return 0, 0


class HidrawButtonMonitor:
    """
    Monitors Steam Deck controller via /dev/hidraw for low-level button detection.
    Detects L4, L5, R4, R5, Steam, and QAM buttons that Steam normally intercepts.
    """

    # Device identification
    VALVE_VID = 0x28DE
    STEAMDECK_PID = 0x1205
    # InputPlumber gives every handheld model its own product id in this range, all with the Deck's report layout.
    INPUTPLUMBER_PIDS = range(0x12F0, 0x1300)
    PACKET_SIZE = 64
    POLL_INTERVAL = 0.004  # 250Hz - matches controller report rate
    SCAN_INTERVAL = 2.0

    # HID ioctl command
    HIDIOCSFEATURE = lambda self, size: (0xC0000000 | (size << 16) | (ord('H') << 8) | 0x06)

    # HID commands for controller initialization
    ID_CLEAR_DIGITAL_MAPPINGS = 0x81
    ID_SET_SETTINGS_VALUES = 0x87
    SETTING_LEFT_TRACKPAD_MODE = 0x07
    SETTING_RIGHT_TRACKPAD_MODE = 0x08
    TRACKPAD_NONE = 0x07
    SETTING_STEAM_WATCHDOG_ENABLE = 0x2D

    # Button masks - ButtonsL (bytes 8-11, uint32 LE)
    BUTTONS_L = {
        'R2': 0x00000001,
        'L2': 0x00000002,
        'R1': 0x00000004,
        'L1': 0x00000008,
        'Y': 0x00000010,
        'B': 0x00000020,
        'X': 0x00000040,
        'A': 0x00000080,
        'DPAD_UP': 0x00000100,
        'DPAD_RIGHT': 0x00000200,
        'DPAD_LEFT': 0x00000400,
        'DPAD_DOWN': 0x00000800,
        'SELECT': 0x00001000,
        'STEAM': 0x00002000,
        'START': 0x00004000,
        'L5': 0x00008000,
        'R5': 0x00010000,
        'LEFT_PAD_TOUCH': 0x00080000,
        'RIGHT_PAD_TOUCH': 0x00100000,
        'L3': 0x00400000,
        'R3': 0x04000000,
    }

    # Button masks - ButtonsH (bytes 12-15, uint32 LE)
    BUTTONS_H = {
        'L4': 0x00000200,
        'R4': 0x00000400,
        'QAM': 0x00040000,
    }

    def __init__(self):
        self.device_fd = None
        self.device_path = None
        self.device_pid = None  # Track which product we connected to
        self.running = False
        self.thread = None
        self._stop_event = threading.Event()
        self._open_error = None
        self.current_buttons = set()
        self.last_buttons_l = 0
        self.last_buttons_h = 0
        self.error_count = 0
        self.initialized = False
        self.lock = threading.Lock()
        logger.debug("HidrawButtonMonitor initialized")

    def find_device(self):
        """Find a controller that sends Steam Deck reports.

        Supports:
        - Steam Deck controller (28DE:1205)
        - InputPlumber virtual controller (28DE:12F0 to 12FF, one per handheld model) on non-Steam Deck handhelds
        """
        deck, virtual = [], []
        try:
            # Numeric order, so hidraw10 sorts after hidraw9 and "last candidate" stays the newest node.
            names = sorted(os.listdir('/sys/class/hidraw'), key=lambda n: (len(n), n))
        except OSError:
            names = []
        for name in names:
            vid, pid = _hidraw_ids(name)
            if vid != self.VALVE_VID or not os.path.exists(f'/dev/{name}'):
                continue
            if pid == self.STEAMDECK_PID:
                deck.append((name, pid))
            elif pid in self.INPUTPLUMBER_PIDS:
                virtual.append((name, pid))

        found = self._pick_gamepad_node(deck) or self._pick_gamepad_node(virtual)
        if found is None:
            return None
        name, self.device_pid = found
        return f'/dev/{name}'

    def _pick_gamepad_node(self, candidates):
        """One USB controller has three hidraw nodes, and only interface 1.2 carries the gamepad data."""
        for name, pid in candidates:
            try:
                if ':1.2/' in os.readlink(f'/sys/class/hidraw/{name}'):
                    return name, pid
            except OSError as e:
                logger.debug(f"Cannot read symlink for {name}: {e}")

        for name, pid in candidates:
            try:
                fd = os.open(f'/dev/{name}', os.O_RDONLY | os.O_NONBLOCK)
            except OSError as e:
                logger.debug(f"Cannot open /dev/{name}: {e}")
                continue
            try:
                readable, _, _ = select.select([fd], [], [], 0.1)
                if readable:
                    os.read(fd, 64)
                    return name, pid
            except OSError:
                pass
            finally:
                os.close(fd)

        return candidates[-1] if candidates else None

    def send_feature_report(self, data):
        """Send a HID feature report to the device."""
        if self.device_fd is None:
            return False
        try:
            # Pad to 64 bytes
            buf = bytes(data) + bytes(64 - len(data))
            fcntl.ioctl(self.device_fd, self.HIDIOCSFEATURE(64), buf)
            return True
        except Exception as e:
            logger.error(f"Failed to send feature report: {e}")
            return False

    def initialize_device(self):
        """Open device and send initialization commands if needed."""
        if self.device_path is None:
            self.device_path = self.find_device()
            if self.device_path is None:
                return False

        try:
            # Only the real Deck controller gets commands, the virtual ones are just read.
            self.device_fd = os.open(self.device_path, os.O_RDWR if self.device_pid == self.STEAMDECK_PID else os.O_RDONLY)
            logger.info(f"Opened {self.device_path} for hidraw monitoring (pid={hex(self.device_pid or 0)})")

            # Only send init commands for real Steam Deck hardware
            if self.device_pid == self.STEAMDECK_PID:
                # Command 1: Clear digital mappings (disable lizard mode)
                if not self.send_feature_report([self.ID_CLEAR_DIGITAL_MAPPINGS]):
                    logger.warning("Failed to send CLEAR_DIGITAL_MAPPINGS")

                # Command 2: Set settings to disable trackpad emulation
                settings_cmd = [
                    self.ID_SET_SETTINGS_VALUES,
                    3,  # Number of settings
                    self.SETTING_LEFT_TRACKPAD_MODE, self.TRACKPAD_NONE,
                    self.SETTING_RIGHT_TRACKPAD_MODE, self.TRACKPAD_NONE,
                    self.SETTING_STEAM_WATCHDOG_ENABLE, 0,
                ]
                if not self.send_feature_report(settings_cmd):
                    logger.warning("Failed to send SET_SETTINGS_VALUES")

                logger.info("Steam Deck controller initialized for full button access")
            else:
                logger.info(f"Virtual/non-Steam Deck controller opened (skipping init commands)")

            self.initialized = True
            self._open_error = None
            return True

        except Exception as e:
            # The loop tries again every few seconds, so the same failure is reported once.
            if str(e) != self._open_error:
                self._open_error = str(e)
                logger.error(f"Failed to initialize hidraw device: {e}")
            self._close_device()
            return False

    def start(self):
        """Start the background monitoring thread."""
        if self.running:
            logger.warning("HidrawButtonMonitor already running")
            return True

        # A fresh event per run, so a thread left over from a quick stop/start can't come back to life.
        self._stop_event = threading.Event()
        self.running = True
        self.thread = threading.Thread(target=self._monitor_loop, args=(self._stop_event,), daemon=True)
        self.thread.start()
        logger.info("HidrawButtonMonitor started")
        return True

    def stop(self):
        self.running = False
        self._stop_event.set()

        if self.thread is not None:
            self.thread.join(timeout=2.0)
            self.thread = None

        if self.device_fd is not None:
            try:
                os.close(self.device_fd)
            except:
                pass
            self.device_fd = None

        self.initialized = False
        logger.info("HidrawButtonMonitor stopped")

    def _monitor_loop(self, stop_event):
        """Background thread main loop - reads HID packets and generates events."""
        logger.info("HidrawButtonMonitor loop started")
        waiting_logged = False
        max_errors = 10

        while not stop_event.is_set():
            try:
                # InputPlumber may create its controller after the plugin starts, and makes a new one on every switch.
                if not self.initialized or self.device_fd is None:
                    if not self.initialize_device():
                        if not waiting_logged:
                            logger.info("No built-in controller yet, using external controller input until one shows up")
                            waiting_logged = True
                        stop_event.wait(self.SCAN_INTERVAL)
                        continue
                    waiting_logged = False

                # Wait for data with select (timeout to allow checking running flag)
                r, _, _ = select.select([self.device_fd], [], [], 0.1)
                if not r:
                    continue

                # Read packet
                data = os.read(self.device_fd, self.PACKET_SIZE)
                if len(data) >= 16:
                    self._process_packet(data)
                    self.error_count = 0

            except OSError as e:
                self.error_count += 1
                logger.warning(f"Hidraw read error ({self.error_count}): {e}")

                if self.error_count >= max_errors:
                    logger.error("Too many errors, closing device for reconnection")
                    self._close_device()
                    stop_event.wait(self.SCAN_INTERVAL)

            except Exception as e:
                logger.error(f"Unexpected error in hidraw monitor loop: {e}")
                self.error_count += 1
                time.sleep(0.1)

        logger.info("HidrawButtonMonitor loop ended")

    def _close_device(self):
        """Safely close the device for reconnection."""
        if self.device_fd is not None:
            try:
                os.close(self.device_fd)
            except:
                pass
            self.device_fd = None
        self.initialized = False
        self.device_path = None
        self.device_pid = None
        self.error_count = 0
        self.last_buttons_l = 0
        self.last_buttons_h = 0
        with self.lock:
            self.current_buttons = set()

    def _process_packet(self, data):
        """Parse a HID packet and update the held button set."""
        # Parse button states from packet
        buttons_l = struct.unpack('<I', data[8:12])[0]
        buttons_h = struct.unpack('<I', data[12:16])[0]

        # Check if button state changed
        if buttons_l == self.last_buttons_l and buttons_h == self.last_buttons_h:
            return

        new_buttons = set()

        # Check ButtonsL
        for name, mask in self.BUTTONS_L.items():
            if buttons_l & mask:
                new_buttons.add(name)

        # Check ButtonsH
        for name, mask in self.BUTTONS_H.items():
            if buttons_h & mask:
                new_buttons.add(name)

        with self.lock:
            self.current_buttons = new_buttons

        self.last_buttons_l = buttons_l
        self.last_buttons_h = buttons_h

    def get_button_state(self):
        """Get the current complete button state (all currently pressed buttons)."""
        with self.lock:
            return list(self.current_buttons)

    def get_status(self):
        """Get monitor status for diagnostics."""
        with self.lock:
            return {
                "running": self.running,
                "initialized": self.initialized,
                "device_path": self.device_path,
                "error_count": self.error_count,
                "current_buttons": list(self.current_buttons),
                "last_buttons_l": hex(self.last_buttons_l),
                "last_buttons_h": hex(self.last_buttons_h),
            }


class TritonHidrawMonitor:
    VALVE_VID = 0x28DE
    # Same devices SDL drives: Triton wired, Triton BLE, Proteus dongle (the Puck), Nereid dongle.
    PRODUCT_IDS = (0x1302, 0x1303, 0x1304, 0x1305)
    # State reports all start with seq + u32 buttons
    INPUT_REPORT_IDS = (0x42, 0x45, 0x47)
    # Keeps short keyboard/mouse reports from lizard-mode interfaces from passing as state reports.
    MIN_INPUT_LEN = 32
    PACKET_SIZE = 64
    SCAN_INTERVAL = 2.0
    NO_INPUT_LOG_SEC = 10.0

    BUTTONS = {
        0x00000020: 'R3',
        0x00000080: 'R4',
        0x00000100: 'R5',
        0x00000200: 'R1',
        0x00008000: 'L3',
        0x00020000: 'L4',
        0x00040000: 'L5',
        0x00080000: 'L1',
        0x00200000: 'RIGHT_PAD_TOUCH',
        0x00800000: 'R2',
        0x02000000: 'LEFT_PAD_TOUCH',
        0x08000000: 'L2',
    }

    def __init__(self):
        self.device_fds = []
        self.device_paths = []
        self._fd_paths = {}
        self.running = False
        self.thread = None
        self._stop_event = threading.Event()
        self.current_buttons = set()
        self._fd_masks = {}
        self._fd_buttons = {}
        self.last_buttons = 0
        self.error_count = 0
        self.initialized = False
        self.lock = threading.Lock()
        self._open_warned = set()
        self._input_seen = set()
        self._other_ids = {}
        self._opened_at = 0.0
        self._no_input_logged = False
        logger.debug("TritonHidrawMonitor initialized")

    def find_devices(self):
        found = []
        try:
            names = os.listdir('/sys/class/hidraw')
        except OSError:
            return found
        for name in names:
            vid, pid = _hidraw_ids(name)
            if vid == self.VALVE_VID and pid in self.PRODUCT_IDS:
                found.append(f'/dev/{name}')
        return found

    # Opens nodes that aren't open yet, so a second dongle or a cable/Bluetooth link joins while others are in use.
    def initialize_device(self):
        had_devices = bool(self.device_fds)
        for path in self.find_devices():
            if path in self.device_paths:
                continue
            try:
                fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
            except OSError as e:
                # The plugin runs as the desktop user, so access depends on the distro's Steam udev rules.
                if path not in self._open_warned:
                    self._open_warned.add(path)
                    logger.warning(f"Cannot open {path} for Steam Controller input: {e}")
                continue
            self.device_fds.append(fd)
            self.device_paths.append(path)
            self._fd_paths[fd] = path
            logger.info(f"Opened {path} for Triton hidraw monitoring (read-only)")
        if not self.device_fds:
            return False
        self.initialized = True
        if not had_devices:
            self._opened_at = time.monotonic()
            self._other_ids = {}
            self._no_input_logged = False
        return True

    def start(self):
        if self.running:
            return True
        # A fresh event per run, so a thread left over from a quick stop/start can't come back to life.
        self._stop_event = threading.Event()
        self.running = True
        self.thread = threading.Thread(target=self._monitor_loop, args=(self._stop_event,), daemon=True)
        self.thread.start()
        logger.info("TritonHidrawMonitor started")
        return True

    def stop(self):
        self.running = False
        self._stop_event.set()
        if self.thread is not None:
            self.thread.join(timeout=2.0)
            self.thread = None
        self._close_devices()
        logger.info("TritonHidrawMonitor stopped")

    def _drop_fd(self, fd):
        try:
            os.close(fd)
        except OSError:
            pass
        path = self._fd_paths.pop(fd, None)
        if fd in self.device_fds:
            self.device_fds.remove(fd)
        if path in self.device_paths:
            self.device_paths.remove(path)
        self._fd_masks.pop(fd, None)
        self._input_seen.discard(fd)
        if not self.device_fds:
            self.initialized = False
        with self.lock:
            self._fd_buttons.pop(fd, None)
            self.current_buttons = set().union(*self._fd_buttons.values())

    def _close_devices(self):
        for fd in list(self.device_fds):
            self._drop_fd(fd)

    def _monitor_loop(self, stop_event):
        logger.info("TritonHidrawMonitor loop started")
        waiting_logged = False
        last_scan = 0.0

        while not stop_event.is_set():
            try:
                # Keep scanning: the Puck often shows up after the plugin starts (docking, hubs, Bluetooth pairing).
                if time.monotonic() - last_scan >= self.SCAN_INTERVAL:
                    last_scan = time.monotonic()
                    self.initialize_device()
                if not self.device_fds:
                    if not waiting_logged:
                        logger.info("No Steam Controller (2026) hidraw device yet, will pick it up when connected")
                        waiting_logged = True
                    stop_event.wait(self.SCAN_INTERVAL)
                    continue
                waiting_logged = False

                r, _, _ = select.select(self.device_fds, [], [], 0.1)
                for fd in r:
                    try:
                        data = os.read(fd, self.PACKET_SIZE)
                    except BlockingIOError:
                        continue
                    except OSError as e:
                        # Unplugged devices fail reads; close just this node, the next scan picks up any replacement.
                        self.error_count += 1
                        logger.info(f"Closing {self._fd_paths.get(fd)} after read error: {e}")
                        self._drop_fd(fd)
                        continue
                    if not data:
                        self._drop_fd(fd)
                        continue
                    self._handle_report(fd, data)
                self._log_if_no_input()

            except Exception as e:
                logger.error(f"Unexpected error in Triton monitor loop: {e}")
                self.error_count += 1
                stop_event.wait(0.1)

        logger.info("TritonHidrawMonitor loop ended")

    def _handle_report(self, fd, data):
        report_id = data[0]
        if report_id in self.INPUT_REPORT_IDS and len(data) >= self.MIN_INPUT_LEN:
            if fd not in self._input_seen:
                self._input_seen.add(fd)
                logger.info(f"Steam Controller input on {self._fd_paths.get(fd)}: report 0x{report_id:02x}, {len(data)} bytes")
            self._process_packet(fd, data)
        elif not self._input_seen:
            self._other_ids[report_id] = self._other_ids.get(report_id, 0) + 1

    # Leaves a trace in user logs when a firmware update moves the state report to an ID we don't know yet.
    def _log_if_no_input(self):
        if self._input_seen or self._no_input_logged or not self._other_ids:
            return
        if time.monotonic() - self._opened_at < self.NO_INPUT_LOG_SEC:
            return
        self._no_input_logged = True
        seen = ", ".join(f"0x{rid:02x} x{count}" for rid, count in sorted(self._other_ids.items()))
        logger.info(f"No Steam Controller state reports in {self.NO_INPUT_LOG_SEC:.0f}s (controller off or unknown format); other report ids: {seen}")

    def _process_packet(self, fd, data):
        buttons = struct.unpack('<I', data[2:6])[0]
        if self._fd_masks.get(fd) == buttons:
            return
        self._fd_masks[fd] = buttons
        names = {name for mask, name in self.BUTTONS.items() if buttons & mask}
        with self.lock:
            # Each interface is its own controller slot, so a second controller can't overwrite the first one's buttons.
            self._fd_buttons[fd] = names
            self.current_buttons = set().union(*self._fd_buttons.values())
        self.last_buttons = buttons

    def get_button_state(self):
        with self.lock:
            return list(self.current_buttons)

    def get_status(self):
        with self.lock:
            return {
                "running": self.running,
                "initialized": self.initialized,
                "device_paths": list(self.device_paths),
                "input_paths": [self._fd_paths.get(fd) for fd in list(self._input_seen)],
                "error_count": self.error_count,
                "current_buttons": list(self.current_buttons),
                "last_buttons": hex(self.last_buttons),
            }

for _p in [ROOT_PY_MODULES_DIR, BIN_PY_MODULES_DIR]:
    if os.path.exists(_p):
        if _p in sys.path:
            sys.path.remove(_p)
        sys.path.insert(0, _p)

try:
    import evdev
    EVDEV_AVAILABLE = True
except ImportError as e:
    EVDEV_AVAILABLE = False
    logger.warning(f"evdev import failed: {e}")
except Exception as e:
    EVDEV_AVAILABLE = False
    logger.warning(f"evdev import error ({type(e).__name__}): {e}")


class EvdevGamepadMonitor:
    """
    Monitors external gamepads (Xbox, PlayStation, etc.) via Linux evdev.
    Filters out Valve's built-in controller (handled by HidrawButtonMonitor).
    """

    SCAN_INTERVAL = 5.0      # seconds between device scans
    CACHE_CLEAR_INTERVAL = 60  # seconds before re-checking rejected devices

    BUTTON_MAP = {
        304: 'A',       # BTN_A / BTN_SOUTH
        305: 'B',       # BTN_B / BTN_EAST
        307: 'X',       # BTN_X / BTN_NORTH (note: 306 is BTN_C)
        308: 'Y',       # BTN_Y / BTN_WEST
        310: 'L1',      # BTN_TL
        311: 'R1',      # BTN_TR
        312: 'L2',      # BTN_TL2
        313: 'R2',      # BTN_TR2
        314: 'SELECT',  # BTN_SELECT
        315: 'START',   # BTN_START
        316: 'STEAM',   # BTN_MODE
        317: 'L3',      # BTN_THUMBL
        318: 'R3',      # BTN_THUMBR
    }

    def __init__(self):
        self.running = False
        self.thread = None
        self.devices = {}  # fd -> InputDevice
        self.device_paths = set()  # tracked device paths
        self._rejected_paths = set()  # paths we already checked and dismissed
        self._last_cache_clear = 0
        self.current_buttons = set()
        self.lock = threading.Lock()
        self.last_scan_time = 0
        logger.debug("EvdevGamepadMonitor initialized")

    def _is_gamepad(self, dev):
        try:
            caps = dev.capabilities(verbose=False)
            keys = set(caps.get(evdev.ecodes.EV_KEY, []))
            return bool(keys & {
                evdev.ecodes.BTN_SOUTH,
                evdev.ecodes.BTN_EAST,
                evdev.ecodes.BTN_NORTH,
                evdev.ecodes.BTN_WEST,
            })
        except Exception:
            return False

    def _scan_devices(self):
        """Find new external gamepads, skip Valve and virtual devices."""
        if not EVDEV_AVAILABLE:
            return

        now = time.time()
        if now - self._last_cache_clear >= self.CACHE_CLEAR_INTERVAL:
            self._rejected_paths.clear()
            self._last_cache_clear = now

        try:
            for path in evdev.list_devices():
                if path in self.device_paths or path in self._rejected_paths:
                    continue

                try:
                    dev = evdev.InputDevice(path)
                except Exception:
                    self._rejected_paths.add(path)
                    continue

                if not self._is_gamepad(dev):
                    dev.close()
                    self._rejected_paths.add(path)
                    continue

                with self.lock:
                    self.devices[dev.fd] = dev
                    self.device_paths.add(path)
                logger.info(f"EvdevGamepadMonitor: found gamepad '{dev.name}' at {path}")

        except Exception as e:
            logger.debug(f"EvdevGamepadMonitor: scan error: {e}")

    def start(self):
        if self.running:
            return True
        self.running = True
        self.thread = threading.Thread(target=self._monitor_loop, daemon=True)
        self.thread.start()
        logger.info("EvdevGamepadMonitor started")
        return True

    def stop(self):
        self.running = False
        if self.thread is not None:
            self.thread.join(timeout=2.0)
            self.thread = None

        with self.lock:
            for dev in self.devices.values():
                try:
                    dev.close()
                except Exception:
                    pass
            self.devices.clear()
            self.device_paths.clear()
            self._rejected_paths.clear()
            self.current_buttons.clear()

        logger.info("EvdevGamepadMonitor stopped")

    def _monitor_loop(self):
        logger.info("EvdevGamepadMonitor loop started")

        while self.running:
            now = time.time()
            if now - self.last_scan_time >= self.SCAN_INTERVAL:
                self._scan_devices()
                self.last_scan_time = now

            with self.lock:
                if not self.devices:
                    has_devices = False
                else:
                    has_devices = True
                    fds = list(self.devices.keys())

            if not has_devices:
                time.sleep(0.5)
                continue

            try:
                readable, _, _ = select.select(fds, [], [], 0.1)
            except (ValueError, OSError):
                # Bad fd, a device probably disconnected
                self._remove_stale_devices()
                continue

            for fd in readable:
                with self.lock:
                    dev = self.devices.get(fd)
                if dev is None:
                    continue

                try:
                    for event in dev.read():
                        if event.type == 1:  # EV_KEY
                            name = self.BUTTON_MAP.get(event.code)
                            if name is not None:
                                with self.lock:
                                    if event.value == 1:  # pressed
                                        self.current_buttons.add(name)
                                    elif event.value == 0:  # released
                                        self.current_buttons.discard(name)
                except OSError:
                    logger.info(f"EvdevGamepadMonitor: device disconnected (fd={fd})")
                    self._remove_device(fd)
                except Exception as e:
                    logger.debug(f"EvdevGamepadMonitor: read error fd={fd}: {e}")
                    self._remove_device(fd)

        logger.info("EvdevGamepadMonitor loop ended")

    def _remove_device(self, fd):
        with self.lock:
            dev = self.devices.pop(fd, None)
            if dev:
                self.device_paths.discard(dev.path)
                self._rejected_paths.discard(dev.path)
                try:
                    dev.close()
                except Exception:
                    pass

    def _remove_stale_devices(self):
        with self.lock:
            stale = []
            for fd, dev in self.devices.items():
                try:
                    os.fstat(fd)
                except OSError:
                    stale.append(fd)
            for fd in stale:
                dev = self.devices.pop(fd, None)
                if dev:
                    self.device_paths.discard(dev.path)
                    self._rejected_paths.discard(dev.path)
                    logger.info(f"EvdevGamepadMonitor: removed stale device '{dev.name}'")
                    try:
                        dev.close()
                    except Exception:
                        pass

    def get_button_state(self):
        with self.lock:
            return list(self.current_buttons)

    def get_status(self):
        with self.lock:
            device_names = [dev.name for dev in self.devices.values()]
            return {
                "running": self.running,
                "available": EVDEV_AVAILABLE,
                "device_count": len(self.devices),
                "devices": device_names,
                "current_buttons": list(self.current_buttons),
            }


class CustomBindingMonitor:
    # One monitor for all custom bindings; each reports its own token (CUSTOM_SHORTCUT / CUSTOM_PAUSE / CUSTOM_TOGGLE / CUSTOM_RETRY).
    SCAN_INTERVAL = 5.0

    def __init__(self, controller_state_fn=None):
        self.running = False
        self.thread = None
        self.lock = threading.Lock()
        self.current_buttons = set()
        self._bindings = {}          # token -> descriptor dict
        self._bindings_dirty = True
        self._evdev_devices = {}
        self._last_scan = 0
        self._controller_state_fn = controller_state_fn
        logger.debug("CustomBindingMonitor initialized")

    def set_bindings(self, bindings):
        clean = {t: d for t, d in (bindings or {}).items() if isinstance(d, dict)}
        with self.lock:
            self._bindings = clean
            self._bindings_dirty = True

    # Back-compat single-binding entry point (main shortcut).
    def set_descriptor(self, descriptor):
        self.set_bindings({"CUSTOM_SHORTCUT": descriptor} if isinstance(descriptor, dict) else {})

    def start(self):
        if self.running:
            return True
        self.running = True
        self.thread = threading.Thread(target=self._monitor_loop, daemon=True)
        self.thread.start()
        logger.info("CustomBindingMonitor started")
        return True

    def stop(self):
        self.running = False
        if self.thread is not None:
            self.thread.join(timeout=2.0)
            self.thread = None
        self._close_all()
        logger.info("CustomBindingMonitor stopped")

    def _close_all(self):
        for dev in list(self._evdev_devices.values()):
            try:
                dev.close()
            except Exception:
                pass
        self._evdev_devices = {}
        self._last_scan = 0

    def _monitor_loop(self):
        logger.info("CustomBindingMonitor loop started")
        while self.running:
            with self.lock:
                if self._bindings_dirty:
                    self._bindings_dirty = False
                    self._close_all()
                    self.current_buttons = set()
                bindings = dict(self._bindings)
            evdev_b = {t: d for t, d in bindings.items() if d.get("kind") == "evdev"}
            token_b = {t: d for t, d in bindings.items() if d.get("kind") == "tokens"}
            try:
                matched = set()
                if evdev_b:
                    matched |= self._poll_evdev(evdev_b)
                if token_b:
                    matched |= self._poll_tokens(token_b)
                if not evdev_b and not token_b:
                    time.sleep(0.2)
                with self.lock:
                    self.current_buttons = matched
            except Exception as e:
                logger.debug(f"CustomBindingMonitor loop error: {e}")
                time.sleep(0.2)
        self._close_all()
        logger.info("CustomBindingMonitor loop ended")

    def _poll_evdev(self, evdev_bindings):
        all_codes = set()
        for d in evdev_bindings.values():
            all_codes |= set(d.get("codes", []))
        if not all_codes or not EVDEV_AVAILABLE:
            time.sleep(0.2)
            return set()
        now = time.time()
        if now - self._last_scan >= self.SCAN_INTERVAL:
            self._scan_evdev(all_codes)
            self._last_scan = now
        if not self._evdev_devices:
            time.sleep(0.2)
            return set()
        fds = [dev.fd for dev in self._evdev_devices.values()]
        try:
            r, _, _ = select.select(fds, [], [], 0.05)
        except (OSError, ValueError):
            self._close_all()
            return set()
        for fd in r:
            dev = self._evdev_devices.get(fd)
            if dev is None:
                continue
            try:
                for _ in dev.read():
                    pass
            except OSError:
                self._drop_evdev(fd)
            except Exception:
                pass
        held = set()
        for dev in list(self._evdev_devices.values()):
            try:
                held.update(dev.active_keys())
            except OSError:
                self._drop_evdev(dev.fd)
            except Exception:
                pass
        matched = set()
        for token, d in evdev_bindings.items():
            codes = set(d.get("codes", []))
            if codes and codes.issubset(held):
                matched.add(token)
        return matched

    def _poll_tokens(self, token_bindings):
        if self._controller_state_fn is None:
            time.sleep(0.2)
            return set()
        try:
            current = set(self._controller_state_fn())
        except Exception:
            current = set()
        matched = set()
        for token, d in token_bindings.items():
            names = set(d.get("names", []))
            if names and names.issubset(current):
                matched.add(token)
        time.sleep(0.03)
        return matched

    def _scan_evdev(self, codes):
        open_paths = {dev.path for dev in self._evdev_devices.values()}
        try:
            paths = evdev.list_devices()
        except Exception:
            return
        for path in paths:
            if path in open_paths:
                continue
            try:
                dev = evdev.InputDevice(path)
            except Exception:
                continue
            try:
                caps = set(dev.capabilities().get(evdev.ecodes.EV_KEY, []))
            except Exception:
                caps = set()
            if codes & caps:
                self._evdev_devices[dev.fd] = dev
                logger.info(f"CustomBindingMonitor: watching evdev '{dev.name}' for custom binding")
            else:
                try:
                    dev.close()
                except Exception:
                    pass

    def _drop_evdev(self, fd):
        dev = self._evdev_devices.pop(fd, None)
        if dev:
            try:
                dev.close()
            except Exception:
                pass

    def get_button_state(self):
        with self.lock:
            return list(self.current_buttons)

    def get_status(self):
        with self.lock:
            bindings = {t: (d.get("label") if isinstance(d, dict) else None) for t, d in self._bindings.items()}
            current = list(self.current_buttons)
        return {
            "running": self.running,
            "bindings": bindings,
            "evdev_available": EVDEV_AVAILABLE,
            "current_buttons": current,
        }


class ButtonCalibrator:
    """Button capture for the window that asks to hold a button"""

    HOLD_SEC = 2.0
    RELEASE_SEC = 0.12
    DEBOUNCE_SEC = 0.15
    KEEPALIVE_SEC = 5.0

    MODS = {29: "Ctrl", 97: "Ctrl", 56: "Alt", 100: "Alt",
            42: "Shift", 54: "Shift", 125: "Meta", 126: "Meta"}

    # Controller token set -> frontend InputMode value
    TOKEN_SET_TO_MODE = {
        frozenset(["L4"]): 0,
        frozenset(["R4"]): 1,
        frozenset(["L5"]): 2,
        frozenset(["R5"]): 3,
        frozenset(["L3"]): 7,
        frozenset(["R3"]): 8,
        frozenset(["L4", "R4"]): 4,
        frozenset(["L5", "R5"]): 5,
        frozenset(["L3", "R3"]): 9,
        frozenset(["LEFT_PAD_TOUCH", "RIGHT_PAD_TOUCH"]): 6,
    }

    _PAD_TOUCH_TOKENS = frozenset(["LEFT_PAD_TOUCH", "RIGHT_PAD_TOUCH"])

    def __init__(self, controller_state_fn):
        self.lock = threading.Lock()
        self.thread = None
        self.running = False
        self.phase = "IDLE"
        self.detected = None
        self.label = None
        self.matched_input_mode = None
        self.pressed_label = ""
        self.progress = 0.0
        self.last_poll = 0
        self._controller_state_fn = controller_state_fn
        self._evdev_devices = {}
        self._baseline_keys = set()
        self._resting_pads = set()

    def start(self):
        self._teardown()
        self._resting_pads = set(self._controller_state_fn()) & self._PAD_TOUCH_TOKENS
        with self.lock:
            self.phase = "WAITING"
            self.detected = None
            self.label = None
            self.matched_input_mode = None
            self.pressed_label = ""
            self.progress = 0.0
            self.last_poll = time.time()
        self.running = True
        self.thread = threading.Thread(target=self._run, daemon=True)
        self.thread.start()
        return True

    def cancel(self):
        self._teardown()
        with self.lock:
            if self.phase not in ("DONE", "DETECTED"):
                self.phase = "CANCELLED"

    def _teardown(self):
        self.running = False
        if self.thread is not None:
            self.thread.join(timeout=2.0)
            self.thread = None
        self._close_all()

    def get_state(self):
        with self.lock:
            self.last_poll = time.time()
            return {
                "phase": self.phase,
                "descriptor": self.detected,
                "label": self.label,
                "matched_input_mode": self.matched_input_mode,
                "pressed": self.pressed_label,
                "progress": round(self.progress, 2),
            }

    def _run(self):
        try:
            self._open_keyboards()
            self._baseline_keys = self._held_keys()  # ignore any key already down at open
            if not self.running:
                return
            self._do_capture()
        except Exception as e:
            logger.error(f"ButtonCalibrator error: {e}")
            with self.lock:
                if self.phase not in ("DONE", "DETECTED"):
                    self.phase = "TIMEOUT"
        finally:
            self.running = False
            self._close_all()

    def _open_keyboards(self):
        if not EVDEV_AVAILABLE:
            return
        try:
            paths = evdev.list_devices()
        except Exception:
            return
        for p in paths:
            try:
                d = evdev.InputDevice(p)
            except Exception:
                continue
            try:
                caps = set(d.capabilities().get(evdev.ecodes.EV_KEY, []))
            except Exception:
                caps = set()
            if evdev.ecodes.KEY_A in caps:
                self._evdev_devices[d.fd] = d
            else:
                try:
                    d.close()
                except Exception:
                    pass

    def _do_capture(self):
        held_cand = None
        held_since = 0
        last_seen = 0
        release_since = None
        while self.running:
            cand, pressed_label = self._sample()
            now = time.time()
            with self.lock:
                phase = self.phase
                self.pressed_label = pressed_label
                stale = (now - self.last_poll) > self.KEEPALIVE_SEC

            # Modal stopped polling (closed) - cancel rather than run forever
            if stale:
                with self.lock:
                    if self.phase not in ("DONE", "DETECTED"):
                        self.phase = "CANCELLED"
                return

            if phase == "WAITING":
                if cand is not None and cand == held_cand:
                    last_seen = now
                elif held_cand is not None and cand is not None and now - last_seen < self.DEBOUNCE_SEC:
                    pass
                else:
                    held_cand = cand
                    held_since = now
                    last_seen = now
                if held_cand is not None:
                    prog = min(1.0, (now - held_since) / self.HOLD_SEC)
                    with self.lock:
                        self.progress = prog
                    if prog >= 1.0:
                        self._capture(held_cand)
                else:
                    with self.lock:
                        self.progress = 0.0
            elif phase == "DETECTED":
                if cand is None:
                    if release_since is None:
                        release_since = now
                    elif now - release_since >= self.RELEASE_SEC:
                        with self.lock:
                            self.phase = "DONE"
                        return
                else:
                    release_since = None
            time.sleep(0.03)

    def _capture(self, cand):
        if cand[0] == "controller":
            token_set = cand[1]
            label = self._token_label(token_set)
            mode = self.TOKEN_SET_TO_MODE.get(token_set)
            with self.lock:
                self.label = label
                if mode is not None:
                    self.matched_input_mode = mode
                    self.detected = None
                else:
                    self.matched_input_mode = None
                    self.detected = {"kind": "tokens", "names": sorted(token_set), "label": label}
                self.phase = "DETECTED"
        else:
            codes = sorted(cand[1])
            label = self._evdev_label(codes)
            with self.lock:
                self.detected = {"kind": "evdev", "codes": codes, "label": label}
                self.matched_input_mode = None
                self.label = label
                self.phase = "DETECTED"

    def _sample(self):
        try:
            tokens = set(self._controller_state_fn())
        except Exception:
            tokens = set()
        tokens.discard("CUSTOM_SHORTCUT")
        # A thumb that was already on a pad when the window opened is not a choice, so the pad counts only once it was let go.
        self._resting_pads &= tokens
        tokens -= self._resting_pads
        # A thumb resting on a pad during calibration would otherwise end up inside the binding.
        if tokens - self._PAD_TOUCH_TOKENS:
            tokens -= self._PAD_TOUCH_TOKENS
        keys = {k for k in (self._held_keys() - self._baseline_keys) if k < 0x100}

        labels = []
        if tokens:
            labels.append(self._token_label(frozenset(tokens)))
        if keys:
            labels.append(self._evdev_label(sorted(keys)))
        pressed_label = " , ".join(labels)

        cand = None
        if tokens:
            cand = ("controller", frozenset(tokens))
        elif keys:
            cand = ("keyboard", frozenset(keys))
        return cand, pressed_label

    def _held_keys(self):
        self._drain_evdev()
        held = set()
        for d in list(self._evdev_devices.values()):
            try:
                held.update(d.active_keys())
            except OSError:
                self._drop_evdev(d.fd)
            except Exception:
                pass
        return held

    def _drain_evdev(self):
        fds = [d.fd for d in self._evdev_devices.values()]
        if not fds:
            return
        try:
            r, _, _ = select.select(fds, [], [], 0)
        except (OSError, ValueError):
            return
        for fd in r:
            d = self._evdev_devices.get(fd)
            if d is None:
                continue
            try:
                for _ in d.read():
                    pass
            except OSError:
                self._drop_evdev(fd)
            except Exception:
                pass

    def _token_label(self, tokens):
        pretty = {"LEFT_PAD_TOUCH": "Left Pad Touch", "RIGHT_PAD_TOUCH": "Right Pad Touch"}
        return " + ".join(pretty.get(t, t) for t in sorted(tokens))

    def _code_name(self, code):
        try:
            name = evdev.ecodes.bytype[evdev.ecodes.EV_KEY].get(code)
        except Exception:
            name = None
        if isinstance(name, (list, tuple)):
            name = name[0]
        return name or f"CODE_{code}"

    def _evdev_label(self, codes):
        mod_parts = []
        other_parts = []
        for c in codes:
            if c in self.MODS:
                if self.MODS[c] not in mod_parts:
                    mod_parts.append(self.MODS[c])
            else:
                nm = self._code_name(c)
                for pfx in ("KEY_", "BTN_"):
                    if nm.startswith(pfx):
                        nm = nm[len(pfx):]
                other_parts.append(nm.replace("_", " ").title())
        parts = mod_parts + other_parts
        return " + ".join(parts) if parts else "Key"

    def _drop_evdev(self, fd):
        d = self._evdev_devices.pop(fd, None)
        if d:
            try:
                d.close()
            except Exception:
                pass

    def _close_all(self):
        for d in list(self._evdev_devices.values()):
            try:
                d.close()
            except Exception:
                pass
        self._evdev_devices = {}
        self._baseline_keys = set()


class SettingsManager:
    def __init__(self, name, settings_directory):
        self.settings_path = os.path.join(settings_directory, f"{name}.json")
        self.settings = {}
        logger.debug(f"SettingsManager initialized with path: {self.settings_path}")

    def read(self):
        try:
            if os.path.exists(self.settings_path):
                with open(self.settings_path, 'r') as f:
                    self.settings = json.load(f)
                logger.debug(f"Settings loaded from {self.settings_path}")
            else:
                logger.warning(f"Settings file does not exist: {self.settings_path}")
        except Exception as e:
            logger.error(f"Failed to read settings: {str(e)}")
            logger.error(traceback.format_exc())

    def set_setting(self, key, value):
        try:
            # re-read so manual edits to the file are not overwritten by stale memory
            self.read()
            self.settings[key] = value
            os.makedirs(os.path.dirname(self.settings_path), exist_ok=True)
            with open(self.settings_path, 'w') as f:
                json.dump(self.settings, f, indent=4)
            logger.debug(f"Saved setting {key}={_mask_for_log(key, value)}")
            return True
        except Exception as e:
            logger.error(f"Failed to save setting {key}: {str(e)}")
            logger.error(traceback.format_exc())
            return False

    def get_setting(self, key, default=None):
        value = self.settings.get(key, default)
        logger.debug(f"Getting setting {key}: {_mask_for_log(key, value)}")
        return value


def get_cmd_output(cmd, log=True):
    if log:
        logger.debug(f"Executing command: {cmd}")

    try:
        output = subprocess.getoutput(cmd).strip()
        logger.debug(f"Command output: {output[:100]}{'...' if len(output) > 100 else ''}")
        return output
    except Exception as e:
        logger.error(f"Command execution failed: {str(e)}")
        logger.error(traceback.format_exc())
        return f"Error: {str(e)}"


def get_all_children(pid: int) -> list[str]:
    try:
        # One listing for all, because asking ps about every process on its own would delay the pause.
        listing = subprocess.run(["ps", "-eo", "pid=,ppid="], stdout=subprocess.PIPE, text=True).stdout
    except Exception as e:
        logger.error(f"Error finding child processes for pid {pid}: {e}")
        return []
    children = {}
    for line in listing.splitlines():
        child, parent = line.split()
        children.setdefault(parent, []).append(child)
    pids = []
    parents = [str(pid)]
    while parents:
        found = children.get(parents.pop(0), [])
        pids += found
        parents += found
    return pids


def signal_pids(pids, sig):
    delivered = 0
    for pid in pids:
        try:
            os.kill(pid, sig)
            delivered += 1
        except ProcessLookupError:
            pass
        except OSError as e:
            logger.error(f"Could not send {sig.name} to pid {pid}: {e}")
    return delivered


def _png_dimensions(image_path):
    try:
        with open(image_path, "rb") as f:
            header = f.read(24)
        if len(header) == 24 and header[:8] == b"\x89PNG\r\n\x1a\n":
            return int.from_bytes(header[16:20], "big"), int.from_bytes(header[20:24], "big")
    except OSError:
        pass
    return 0, 0


def _png_complete(image_path):
    w, h = _png_dimensions(image_path)
    if not w or not h:
        return False
    try:
        with open(image_path, "rb") as f:
            f.seek(-8, os.SEEK_END)
            return f.read(8) == b"IEND\xae\x42\x60\x82"
    except OSError:
        return False


def get_base64_image(image_path):
    try:
        if not os.path.exists(image_path):
            logger.error(f"Image file does not exist: {image_path}")
            return ""

        file_size = os.path.getsize(image_path)
        if file_size > 10 * 1024 * 1024:
            logger.warning(f"Image file is very large ({file_size} bytes)")

        with open(image_path, "rb") as image_file:
            content = image_file.read()
            return base64.b64encode(content).decode('utf-8')
    except MemoryError:
        logger.error("Memory error encoding image, trying 1MB chunk")
        with open(image_path, "rb") as image_file:
            content = image_file.read(1024 * 1024)
            return base64.b64encode(content).decode('utf-8')
    except Exception as e:
        logger.error(f"Failed to convert image to base64: {e}")
        return ""


def _png_chunk(tag, data):
    return len(data).to_bytes(4, "big") + tag + data + zlib.crc32(tag + data).to_bytes(4, "big")


def encode_png_rgb(frame, width, height, level=9):
    # raw RGB, no alpha: PNG color type 2, filter 0 on every row
    signature = b"\x89PNG\r\n\x1a\n"
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    row = width * 3
    filtered = b"".join(b"\x00" + frame[i * row:(i + 1) * row] for i in range(height))
    idat = zlib.compress(filtered, level)
    return signature + _png_chunk(b"IHDR", ihdr) + _png_chunk(b"IDAT", idat) + _png_chunk(b"IEND", b"")


def dtraw_to_png(raw_path, png_path, level=1):
    """Re-encode the helper's DTRW frame as a PNG; returns (width, height) or None."""
    try:
        with open(raw_path, "rb") as f:
            data = f.read()
    except OSError as e:
        logger.warning(f"live frame read failed: {e}")
        return None
    if data[:4] != b"DTRW" or len(data) < 12:
        return None
    width, height = struct.unpack("<II", data[4:12])
    rgba = bytearray(data[12:12 + width * height * 4])
    if not width or not height or len(rgba) != width * height * 4:
        return None
    # Deleting every fourth byte runs in C, any per-pixel loop here would take seconds.
    del rgba[3::4]
    png = encode_png_rgb(rgba, width, height, level)
    try:
        with open(png_path, "wb") as f:
            f.write(png)
    except OSError as e:
        logger.warning(f"live frame write failed: {e}")
        return None
    if len(png) > 10_000_000:
        logger.warning(f"live frame PNG is {len(png)} bytes, cloud OCR may reject it")
    return width, height


def max_channel_stddev(frame, width, height):
    total = width * height
    step = max(1, total // 16000)
    sums = [0, 0, 0]
    squares = [0, 0, 0]
    n = 0
    for p in range(0, total, step):
        base = p * 3
        for c in range(3):
            v = frame[base + c]
            sums[c] += v
            squares[c] += v * v
        n += 1
    worst = 0.0
    for c in range(3):
        mean = sums[c] / n
        var = squares[c] / n - mean * mean
        if var > worst:
            worst = var
    return worst ** 0.5


class Plugin:
    _filepath: str = None
    _screenshotPath: str = "/tmp/decky-translator"  # Temporary directory for screenshots (deleted after OCR)
    _settings = None
    _input_language: str = "auto"  # Default to auto-detect
    _target_language: str = "en"
    _input_mode: int = 0  # InputMode.L4_BUTTON in src/Input.tsx
    _hold_time_translate: int = 1000  # Default to 1 second
    _hold_time_dismiss: int = 500  # Default to 0.5 seconds for dismissal
    _confidence_threshold: float = 0.6  # Default confidence threshold
    _rapidocr_confidence: float = 0.5  # RapidOCR-specific confidence threshold (0.0-1.0)
    _rapidocr_box_thresh: float = 0.5  # RapidOCR detection box threshold (0.0-1.0)
    _rapidocr_unclip_ratio: float = 1.6  # RapidOCR box expansion ratio (1.0-3.0)
    _rapidocr_persistent_mode: bool = False  # Keep RapidOCR worker alive between requests
    _chromescreenai_persistent_mode: bool = False  # Keep Chrome Screen AI worker alive between requests
    _ct2_persistent_mode: bool = False  # Keep CT2/NLLB worker alive between requests
    _ct2_model: str = "nllb"
    _pause_game_on_overlay: bool = False  # Default to not pausing game on overlay
    _stopped_pids: list = []  # Processes pause_game froze and resume_game has not released yet
    _quick_toggle_enabled: bool = False  # Default to disabled for quick toggle

    # Live motion-gate state; the gate watches the composited worker stream, base-plane phase-2 shots never feed back into it
    _live_prev_sig: bytes = None
    _live_anchor_sig: bytes = None
    _live_warmup: int = 0
    _live_in_motion: bool = False
    _live_motion_ticks: int = 0
    _live_stable_count: int = 0
    _live_last_clean_md5: str = None
    _live_last_frame_stamp: int = 0
    _live_last_capture_seq: int = -1
    _live_sig_at_capture: bytes = None
    _LIVE_WARMUP_TICKS: int = 4
    _live_watchdog_task = None
    _screenai_update_task = None
    _live_last_activity: float = 0.0
    _live_inflight: int = 0
    _ink_words_lock = asyncio.Lock()
    _LIVE_SESSION_TIMEOUT_S: float = 30.0
    _live_session_lock = None

    # Hidraw button monitor
    _hidraw_monitor: HidrawButtonMonitor = None
    _evdev_monitor: EvdevGamepadMonitor = None
    _triton_monitor: TritonHidrawMonitor = None
    _custom_monitor: CustomBindingMonitor = None
    _custom_binding = None
    _pause_custom_binding = None
    _toggle_custom_binding = None
    _retry_custom_binding = None
    _calibrator = None

    # Provider system
    _provider_manager: ProviderManager = None
    _use_free_providers: bool = True  # Default to free providers (no API key needed)
    _chosen_ocr_provider: str = "chromescreenai"  # The user's pick, while _ocr_provider is the one that reads in the current mode
    _ocr_provider: str = "chromescreenai"  # "rapidocr" (RapidOCR), "ocrspace" (OCR.space), or "googlecloud" (Google Cloud)
    _translation_provider: str = "freegoogle"  # "freegoogle" or "googlecloud"

    # Translation cache
    _translation_cache: TranslationCache = None
    _translation_cache_enabled: bool = True
    _translation_mode: str = "screenshot"

    # User dictionary
    _dictionary: Dictionary = None

    # OCR API configurations - user must provide their own API key
    _google_vision_api_key: str = ""
    _google_translate_api_key: str = ""
    _gemini_api_key: str = ""
    _gemini_model: str = GEMINI_DEFAULT_MODEL

    _has_pngenc = None
    _fallback_dims = None
    _capture_backend = None  # "pipewire" | "spectacle" | "portal" | None
    _session_env = None  # session env (XDG_CURRENT_DESKTOP, DBUS, WAYLAND...)

    def _load_session_env(self):
        # plugin_loader.service starts at boot with no graphical env
        uid = os.getuid()
        desktop_comms = {'plasmashell', 'kwin_wayland', 'kwin_x11', 'gnome-shell', 'sway', 'Hyprland'}
        for proc_path in glob.glob('/proc/[0-9]*'):
            try:
                if os.stat(proc_path).st_uid != uid:
                    continue
                with open(os.path.join(proc_path, 'comm')) as f:
                    if f.read().strip() not in desktop_comms:
                        continue
                with open(os.path.join(proc_path, 'environ'), 'rb') as f:
                    data = f.read()
            except (OSError, PermissionError):
                continue
            result = {}
            for entry in data.split(b'\0'):
                if not entry:
                    continue
                k, _, v = entry.decode(errors='ignore').partition('=')
                if k:
                    result[k] = v
            return result
        return {}

    async def _select_capture_backend(self, env):
        # Webcams are Video/Source nodes too, so only gamescope's own name will do.
        has_gamescope = False
        try:
            proc = await asyncio.create_subprocess_exec(
                '/usr/bin/pw-dump', stdout=PIPE, stderr=PIPE, env=env
            )
            out, _ = await asyncio.wait_for(proc.communicate(), timeout=2.0)
            nodes = json.loads(out)
            for n in nodes:
                props = (n.get('info') or {}).get('props') or {}
                if props.get('media.class') == 'Video/Source' and props.get('node.name') == 'gamescope':
                    has_gamescope = True
                    break
        except Exception as e:
            logger.warning(f"pw-dump backend probe failed: {e}")

        if has_gamescope:
            backend = "pipewire"
        elif "KDE" in env.get("XDG_CURRENT_DESKTOP", "") and os.path.exists("/usr/bin/spectacle"):
            backend = "spectacle"
        elif os.path.exists("/usr/bin/gdbus"):
            backend = "portal"
        else:
            backend = None

        logger.info(f"Capture backend: {backend}")
        return backend

    async def _probe_fallback_dims(self, env):
        try:
            proc = await asyncio.create_subprocess_exec(
                '/usr/bin/pw-dump', stdout=PIPE, stderr=PIPE, env=env
            )
            out, _ = await asyncio.wait_for(proc.communicate(), timeout=2.0)
            nodes = json.loads(out)
            for n in nodes:
                info = n.get('info') or {}
                props = info.get('props') or {}
                if props.get('media.class') != 'Video/Source' or props.get('node.name') != 'gamescope':
                    continue
                for fmt in (info.get('params') or {}).get('EnumFormat', []):
                    sz = fmt.get('size') or {}
                    w, h = sz.get('width'), sz.get('height')
                    if w and h:
                        return (w, h)
            return None
        except Exception as e:
            logger.warning(f"pw-dump dimension probe failed: {e}")
            return None

    # Generic settings handlers
    async def get_setting(self, key, default=None):
        return self._settings.get_setting(key, default)

    async def set_setting(self, key, value):
        logger.debug(f"Setting {key} to: {_mask_for_log(key, value)}")
        if key in SENSITIVE_SETTING_KEYS and isinstance(value, str):
            cleaned = _clean_api_key(value)
            if cleaned != value:
                logger.warning(
                    f"{key} contained whitespace or invisible characters, "
                    f"cleaned (len {len(value)} -> {len(cleaned)})"
                )
            value = cleaned
            logger.info(f"{key} set (len={len(value)})")
        try:
            if key == "target_language":
                self._target_language = value
            elif key == "input_language":
                self._input_language = value
            elif key == "input_mode":
                self._input_mode = value
            elif key == "enabled":
                if self._provider_manager:
                    if value:
                        if self._rapidocr_persistent_mode:
                            self._provider_manager.resume_rapidocr_worker()
                        if self._chromescreenai_persistent_mode:
                            self._provider_manager.resume_chromescreenai_worker()
                        if self._ct2_persistent_mode:
                            self._provider_manager.resume_ct2_worker()
                    else:
                        self._provider_manager.stop_rapidocr_worker()
                        self._provider_manager.stop_chromescreenai_worker()
                        self._provider_manager.stop_ct2_worker()
            elif key == "google_api_key":
                # Single API key for both Vision and Translate
                self._google_vision_api_key = value
                self._google_translate_api_key = value
                # Update provider manager with new API key
                if self._provider_manager:
                    self._provider_manager.configure(
                        use_free_providers=self._use_free_providers,
                        google_api_key=value,
                        gemini_api_key=self._gemini_api_key,
                        ocr_provider=self._ocr_provider,
                        translation_provider=self._translation_provider
                    )
            elif key == "google_vision_api_key":
                self._google_vision_api_key = value
                # Update provider manager with new API key
                if self._provider_manager:
                    self._provider_manager.configure(
                        use_free_providers=self._use_free_providers,
                        google_api_key=value,
                        gemini_api_key=self._gemini_api_key,
                        ocr_provider=self._ocr_provider,
                        translation_provider=self._translation_provider
                    )
            elif key == "google_translate_api_key":
                self._google_translate_api_key = value
            elif key == "gemini_model":
                self._gemini_model = value
                if self._provider_manager:
                    self._provider_manager.set_gemini_model(value)
            elif key == "gemini_api_key":
                self._gemini_api_key = value
                if self._provider_manager:
                    self._provider_manager.configure(
                        use_free_providers=self._use_free_providers,
                        google_api_key=self._google_vision_api_key,
                        gemini_api_key=value,
                        ocr_provider=self._ocr_provider,
                        translation_provider=self._translation_provider
                    )
            elif key == "hold_time_translate":
                self._hold_time_translate = value
            elif key == "hold_time_dismiss":
                self._hold_time_dismiss = value
            elif key == "confidence_threshold":
                self._confidence_threshold = value
            elif key == "rapidocr_confidence":
                self._rapidocr_confidence = value
                # Update provider manager with new confidence
                if self._provider_manager:
                    self._provider_manager.set_rapidocr_confidence(value)
            elif key == "rapidocr_box_thresh":
                self._rapidocr_box_thresh = value
                if self._provider_manager:
                    self._provider_manager.set_rapidocr_box_thresh(value)
            elif key == "rapidocr_unclip_ratio":
                self._rapidocr_unclip_ratio = value
                if self._provider_manager:
                    self._provider_manager.set_rapidocr_unclip_ratio(value)
            elif key == "rapidocr_persistent_mode":
                self._rapidocr_persistent_mode = bool(value)
                if self._provider_manager:
                    plugin_enabled = self._settings.get_setting("enabled", True)
                    self._provider_manager.set_rapidocr_persistent_mode(
                        self._rapidocr_persistent_mode,
                        apply_to_provider=plugin_enabled,
                    )
                    if not plugin_enabled and not self._rapidocr_persistent_mode:
                        self._provider_manager.stop_rapidocr_worker()
            elif key == "chromescreenai_persistent_mode":
                self._chromescreenai_persistent_mode = bool(value)
                if self._provider_manager:
                    plugin_enabled = self._settings.get_setting("enabled", True)
                    self._provider_manager.set_chromescreenai_persistent_mode(
                        self._chromescreenai_persistent_mode,
                        apply_to_provider=plugin_enabled,
                    )
                    if not plugin_enabled and not self._chromescreenai_persistent_mode:
                        self._provider_manager.stop_chromescreenai_worker()
            elif key == "ct2_persistent_mode":
                self._ct2_persistent_mode = bool(value)
                if self._provider_manager:
                    plugin_enabled = self._settings.get_setting("enabled", True)
                    self._provider_manager.set_ct2_persistent_mode(
                        self._ct2_persistent_mode,
                        apply_to_provider=plugin_enabled,
                    )
                    if not plugin_enabled and not self._ct2_persistent_mode:
                        self._provider_manager.stop_ct2_worker()
            elif key == "ct2_model":
                self._ct2_model = value
                if self._provider_manager:
                    # Unloading waits on any translation holding the worker lock, so keep it off the event loop.
                    await asyncio.to_thread(self._provider_manager.set_ct2_model, value)
            elif key == "pause_game_on_overlay":
                self._pause_game_on_overlay = value
            elif key == "quick_toggle_enabled":
                self._quick_toggle_enabled = value
            elif key == "font_scale":
                pass  # frontend-only, just persist to settings file
            elif key == "show_status_border":
                pass  # frontend-only, just persist to settings file
            elif key == "show_button_hints":
                pass  # frontend-only, just persist to settings file
            elif key == "hide_kofi":
                pass  # frontend-only, just persist to settings file
            elif key == "label_opacity":
                pass  # frontend-only, just persist to settings file
            elif key in ("label_style", "live_label_style"):
                pass  # frontend-only, just persist to settings file
            elif key == "grouping_power":
                pass  # frontend-only, just persist to settings file
            elif key == "hide_identical_translations":
                pass  # frontend-only, just persist to settings file
            elif key == "allow_label_growth":
                pass  # frontend-only, just persist to settings file
            elif key == "shorter_translations":
                pass  # frontend-only, just persist to settings file
            elif key == "live_keep_translation":
                pass  # frontend-only, just persist to settings file
            elif key == "translated_text_alignment":
                pass  # frontend-only, just persist to settings file
            elif key == "translated_text_font_family":
                pass  # frontend-only, just persist to settings file
            elif key == "translated_text_font_style":
                pass  # frontend-only, just persist to settings file
            elif key == "custom_recognition_settings":
                pass  # frontend-only, just persist to settings file
            elif key == "debug_mode":
                logger.setLevel(logging.DEBUG if value else logging.INFO)
            elif key == "use_free_providers":
                self._use_free_providers = value
                # Update provider manager configuration (backwards compatibility)
                if self._provider_manager:
                    self._provider_manager.configure(
                        use_free_providers=value,
                        google_api_key=self._google_vision_api_key,
                        gemini_api_key=self._gemini_api_key,
                        ocr_provider=self._ocr_provider,
                        translation_provider=self._translation_provider
                    )
            elif key == "ocr_provider":
                self._chosen_ocr_provider = value
                await self._apply_ocr_provider()
            elif key == "translation_provider":
                self._translation_provider = value
                # Update provider manager configuration
                if self._provider_manager:
                    self._provider_manager.configure(
                        use_free_providers=self._use_free_providers,
                        google_api_key=self._google_vision_api_key,
                        gemini_api_key=self._gemini_api_key,
                        ocr_provider=self._ocr_provider,
                        translation_provider=value
                    )
                    plugin_enabled = self._settings.get_setting("enabled", True)
                    if value != "ct2":
                        self._provider_manager.stop_ct2_worker()
                    elif plugin_enabled:
                        self._provider_manager.resume_ct2_worker()
            elif key == "translation_cache_enabled":
                self._translation_cache_enabled = bool(value)
            elif key == "custom_binding":
                self._custom_binding = value
                if self._custom_monitor:
                    self._custom_monitor.set_bindings(self._build_custom_bindings())
            elif key == "pause_custom_binding":
                self._pause_custom_binding = value
                if self._custom_monitor:
                    self._custom_monitor.set_bindings(self._build_custom_bindings())
            elif key == "toggle_custom_binding":
                self._toggle_custom_binding = value
                if self._custom_monitor:
                    self._custom_monitor.set_bindings(self._build_custom_bindings())
            elif key == "retry_custom_binding":
                self._retry_custom_binding = value
                if self._custom_monitor:
                    self._custom_monitor.set_bindings(self._build_custom_bindings())
            elif key in ("pause_button", "toggle_labels_button", "retry_button"):
                pass  # matched on the frontend; just needs to persist
            elif key == "translation_mode":
                self._translation_mode = value
                await self._apply_ocr_provider()
            else:
                logger.warning(f"Unknown setting key: {key}")

            return self._settings.set_setting(key, value)
        except Exception as e:
            logger.error(f"Error setting {key}: {str(e)}")
            logger.error(traceback.format_exc())
            return False

    def _ocr_provider_for_mode(self):
        # Live reads with Chrome Screen AI only, so the user's pick waits in the settings until Screenshot is back.
        return "chromescreenai" if self._translation_mode == "live" else self._chosen_ocr_provider

    async def _apply_ocr_provider(self):
        provider = self._ocr_provider_for_mode()
        if provider == self._ocr_provider:
            return
        self._ocr_provider = provider
        # Derive use_free_providers for backwards compatibility
        self._use_free_providers = (provider != "googlecloud")
        if not self._provider_manager:
            return
        self._provider_manager.configure(
            use_free_providers=self._use_free_providers,
            google_api_key=self._google_vision_api_key,
            gemini_api_key=self._gemini_api_key,
            ocr_provider=provider,
            translation_provider=self._translation_provider
        )
        # A live session must not start or end halfway through the swap.
        async with self._session_lock():
            await asyncio.to_thread(self._swap_ocr_workers, provider)

    def _swap_ocr_workers(self, provider):
        manager = self._provider_manager
        # The old engine's worker goes first, so that two are never in memory together.
        if provider != "rapidocr":
            manager.stop_rapidocr_worker()
        if provider != "chromescreenai":
            manager.stop_chromescreenai_worker()
        if not self._settings.get_setting("enabled", True):
            return
        if provider == "rapidocr":
            manager.resume_rapidocr_worker()
        elif provider == "chromescreenai":
            manager.resume_chromescreenai_worker()

    async def get_all_settings(self):
        try:
            settings = {
                "target_language": self._target_language,
                "input_language": self._input_language,
                "input_mode": self._input_mode,
                "enabled": self._settings.get_setting("enabled", True),
                "use_free_providers": self._use_free_providers,
                "ocr_provider": self._chosen_ocr_provider,
                "translation_provider": self._translation_provider,
                "google_api_key": self._google_vision_api_key,  # Single key for frontend
                "google_vision_api_key": self._google_vision_api_key,
                "google_translate_api_key": self._google_translate_api_key,
                "gemini_api_key": self._gemini_api_key,
                "gemini_model": self._gemini_model,
                "hold_time_translate": self._settings.get_setting("hold_time_translate", 1000),
                "hold_time_dismiss": self._settings.get_setting("hold_time_dismiss", 500),
                "confidence_threshold": self._settings.get_setting("confidence_threshold", 0.6),
                "rapidocr_confidence": self._settings.get_setting("rapidocr_confidence", 0.5),
                "rapidocr_box_thresh": self._settings.get_setting("rapidocr_box_thresh", 0.5),
                "rapidocr_unclip_ratio": self._settings.get_setting("rapidocr_unclip_ratio", 1.6),
                "rapidocr_persistent_mode": self._settings.get_setting("rapidocr_persistent_mode", False),
                "chromescreenai_persistent_mode": self._settings.get_setting("chromescreenai_persistent_mode", False),
                "ct2_persistent_mode": self._settings.get_setting("ct2_persistent_mode", False),
                "ct2_model": self._ct2_model,
                "pause_game_on_overlay": self._settings.get_setting("pause_game_on_overlay", False),
                "quick_toggle_enabled": self._settings.get_setting("quick_toggle_enabled", False),
                "pause_button": self._settings.get_setting("pause_button", "none"),
                "toggle_labels_button": self._settings.get_setting("toggle_labels_button", "none"),
                "pause_custom_binding": self._settings.get_setting("pause_custom_binding", None),
                "toggle_custom_binding": self._settings.get_setting("toggle_custom_binding", None),
                "retry_button": self._settings.get_setting("retry_button", "none"),
                "retry_custom_binding": self._settings.get_setting("retry_custom_binding", None),
                "translation_mode": self._settings.get_setting("translation_mode", "screenshot"),
                "debug_mode": self._settings.get_setting("debug_mode", False),
                "font_scale": self._settings.get_setting("font_scale", 1.0),
                "show_status_border": self._settings.get_setting("show_status_border", True),
                "show_button_hints": self._settings.get_setting("show_button_hints", True),
                "label_opacity": self._settings.get_setting("label_opacity", 100),
                "label_style": self._settings.get_setting("label_style", "none"),
                "live_label_style": self._settings.get_setting("live_label_style", "glass"),
                "grouping_power": self._settings.get_setting("grouping_power", 0.25),
                "translated_text_alignment": self._settings.get_setting("translated_text_alignment", "auto"),
                "translated_text_font_family": self._settings.get_setting("translated_text_font_family", ""),
                "translated_text_font_style": self._settings.get_setting("translated_text_font_style", "normal"),
                "hide_identical_translations": self._settings.get_setting("hide_identical_translations", False),
                "allow_label_growth": self._settings.get_setting("allow_label_growth", False),
                "shorter_translations": self._settings.get_setting("shorter_translations", False),
                "live_keep_translation": self._settings.get_setting("live_keep_translation", False),
                "custom_recognition_settings": self._settings.get_setting("custom_recognition_settings", False),
                "translation_cache_enabled": self._translation_cache_enabled,
                "custom_binding": self._settings.get_setting("custom_binding", None),
                # No UI toggle and no default written to the file: the dictionary stays hidden unless set by hand.
                "dictionary_enabled": self._settings.get_setting("dictionary_enabled", False),
                "hide_kofi": self._settings.get_setting("hide_kofi", False),
                # Also set by hand only: test hooks for live mode.
                "live_debug": self._settings.get_setting("live_debug", False),
            }
            return settings
        except Exception as e:
            logger.error(f"Error getting all settings: {str(e)}")
            logger.error(traceback.format_exc())
            return {}

    async def get_gemini_models(self):
        try:
            gemini = self._provider_manager.get_ocr_provider() if (
                self._provider_manager and self._ocr_provider == "gemini_vision"
            ) else None
            if not gemini:
                from providers.gemini_vision import GeminiVisionProvider
                gemini = GeminiVisionProvider(api_key=self._gemini_api_key)
            import asyncio
            return {"models": await asyncio.to_thread(gemini.list_available_models), "replaced": GEMINI_REPLACED_MODELS}
        except Exception as e:
            logger.error(f"Error fetching Gemini models: {e}")
            return {"message": str(e)}

    async def get_provider_status(self):
        try:
            if self._provider_manager:
                return self._provider_manager.get_provider_status()
            return {"error": "Provider manager not initialized"}
        except Exception as e:
            logger.error(f"Error getting provider status: {str(e)}")
            return {"error": str(e)}

    async def check_web_reachability(self):
        try:
            if self._provider_manager:
                return await self._provider_manager.check_web_reachability()
            return {"error": "Provider manager not initialized"}
        except Exception as e:
            logger.error(f"Error checking web reachability: {str(e)}")
            return {"error": str(e)}

    # The handlers await in to_thread, so without a lock a suspended stop could stomp a fresh start.
    def _session_lock(self):
        if self._live_session_lock is None:
            self._live_session_lock = asyncio.Lock()
        return self._live_session_lock

    async def set_session_persistent_ocr(self, active: bool):
        try:
            if not self._provider_manager:
                return False
            # to_thread: these can block seconds on worker locks and shutdown waits, stalling every backend call.
            async with self._session_lock():
                if active:
                    if self._ocr_provider == "rapidocr":
                        await asyncio.to_thread(self._provider_manager.set_rapidocr_persistent_mode, True, apply_to_provider=True)
                    elif self._ocr_provider == "chromescreenai":
                        await asyncio.to_thread(self._provider_manager.set_chromescreenai_persistent_mode, True, apply_to_provider=True)
                        # Live tolerates the faster light model; single-shot keeps full quality.
                        await asyncio.to_thread(self._provider_manager.set_chromescreenai_light_mode, True)
                    return True
                # Restore both providers: the active one may have changed mid-session, leaving the old one forced.
                await asyncio.to_thread(self._provider_manager.set_rapidocr_persistent_mode, self._rapidocr_persistent_mode, apply_to_provider=True)
                if not self._rapidocr_persistent_mode:
                    await asyncio.to_thread(self._provider_manager.stop_rapidocr_worker)
                await asyncio.to_thread(self._provider_manager.set_chromescreenai_light_mode, False)
                await asyncio.to_thread(self._provider_manager.set_chromescreenai_persistent_mode, self._chromescreenai_persistent_mode, apply_to_provider=True)
                if not self._chromescreenai_persistent_mode:
                    await asyncio.to_thread(self._provider_manager.stop_chromescreenai_worker)
                return True
        except Exception as e:
            logger.error(f"set_session_persistent_ocr error: {e}")
            return False

    # Persistent capture worker for the live-mode phase 1 hot path.
    async def set_session_persistent_capture(self, active: bool, appid: int = 0):
        try:
            if not self._provider_manager:
                return False
            async with self._session_lock():
                if active:
                    self._live_last_activity = time.monotonic()
                    await asyncio.to_thread(self._provider_manager.set_capture_persistent_mode, True, apply_to_provider=True, appid=appid)
                    if self._live_watchdog_task is None or self._live_watchdog_task.done():
                        self._live_watchdog_task = asyncio.create_task(self._live_session_watchdog())
                else:
                    task = self._live_watchdog_task
                    self._live_watchdog_task = None
                    # The watchdog tears down via this method; cancelling itself would abort mid-teardown.
                    if task is not None and task is not asyncio.current_task():
                        task.cancel()
                    await asyncio.to_thread(self._provider_manager.set_capture_persistent_mode, False, apply_to_provider=True)
                    await asyncio.to_thread(self._provider_manager.stop_capture_worker)
                    # A tick cancelled mid-flight can leave the last live frame behind.
                    for name in ("live_capture.png", "live_capture.jpg", "live_capture.dtraw", "base_plane.png"):
                        try:
                            os.remove(f"{self._screenshotPath}/{name}")
                        except OSError:
                            pass
                return True
        except Exception as e:
            logger.error(f"set_session_persistent_capture error: {e}")
            return False

    # The frontend owns live-session lifetime; if its JS context dies mid-session nothing else would stop the workers.
    async def _live_session_watchdog(self):
        try:
            while True:
                await asyncio.sleep(5)
                # OCR and translation make no capture calls, so a long phase 2 must not look like a dead frontend.
                if self._live_inflight == 0 and time.monotonic() - self._live_last_activity > self._LIVE_SESSION_TIMEOUT_S:
                    logger.warning("Live session watchdog: no ticks, tearing the session down")
                    await self.set_session_persistent_ocr(False)
                    await self.set_session_persistent_capture(False)
                    return
        except asyncio.CancelledError:
            pass

    async def reset_live_motion_state(self) -> bool:
        self._live_prev_sig = None
        self._live_anchor_sig = None
        self._live_warmup = 0
        self._live_in_motion = False
        self._live_motion_ticks = 0
        self._live_stable_count = 0
        self._live_last_clean_md5 = None
        self._live_last_frame_stamp = 0
        self._live_last_capture_seq = -1
        self._live_sig_at_capture = None
        return True

    # Called after live labels repaint so the repaint itself doesn't register as motion.
    async def notify_live_labels_updated(self) -> bool:
        self._live_in_motion = False
        self._live_motion_ticks = 0
        self._live_stable_count = 0
        # Game-only frames never show our labels, so the gate can compare against the frame OCR read and see what changed since.
        if (self._provider_manager and self._provider_manager.capture_live_ready()
                and self._live_sig_at_capture is not None):
            self._live_anchor_sig = self._live_sig_at_capture
            self._live_prev_sig = self._live_sig_at_capture
            self._live_warmup = 0
        else:
            self._live_warmup = self._LIVE_WARMUP_TICKS
        return True

    # labels: [[id, left, top, right, bottom], ...] in frame pixels. Returns {id: percent of the label's strokes still on screen}.
    async def sync_live_labels(self, labels: list, with_backdrop: bool = False):
        try:
            if not self._provider_manager or not self._provider_manager.capture_live_ready():
                return None
            self._live_last_activity = time.monotonic()
            rows = [tuple(int(v) for v in row[:5]) for row in labels if len(row) >= 5]
            ink = await asyncio.to_thread(self._provider_manager.sync_live_labels, rows)
            if ink is None:
                return None
            return {
                "ink": ink,
                "looks": self._provider_manager.live_label_looks(),
                "backdrop": self._provider_manager.live_backdrop() if with_backdrop else None,
            }
        except Exception as e:
            logger.error(f"sync_live_labels error: {e}")
            return None

    async def live_label_ink(self):
        try:
            if not self._provider_manager or not self._provider_manager.capture_live_ready():
                return None
            self._live_last_activity = time.monotonic()
            res = {"ink": self._provider_manager.live_label_ink()}
            hint = self._provider_manager.live_new_text_box()
            if hint:
                res["new_box"], res["width"], res["height"] = hint
            return res
        except Exception as e:
            logger.error(f"live_label_ink error: {e}")
            return None

    @staticmethod
    def _changed_blocks(a: bytes, b: bytes) -> list:
        return [i for i in range(len(a)) if abs(a[i] - b[i]) >= _BLOCK_DELTA]

    # 'motion' with changed block indices while changing, one 'settled' once calm; anchor compare catches slow drift.
    def _classify_quick_with_sig(self, cur_sig: bytes) -> dict:
        if self._live_anchor_sig is None:
            self._live_anchor_sig = cur_sig
            self._live_prev_sig = cur_sig
            self._live_warmup = self._LIVE_WARMUP_TICKS
            return {"motion": "no_motion"}
        if self._live_warmup > 0:
            self._live_warmup -= 1
            self._live_anchor_sig = cur_sig
            self._live_prev_sig = cur_sig
            return {"motion": "no_motion"}

        changed_prev = self._changed_blocks(self._live_prev_sig, cur_sig)
        changed_anchor = self._changed_blocks(self._live_anchor_sig, cur_sig)
        self._live_prev_sig = cur_sig

        if len(changed_prev) >= _MIN_CHANGED_BLOCKS or (
            not self._live_in_motion and len(changed_anchor) >= _MIN_CHANGED_BLOCKS
        ):
            if not self._live_in_motion:
                logger.info(f"[motion] start (prev={len(changed_prev)}, anchor={len(changed_anchor)} blocks)")
            self._live_in_motion = True
            self._live_motion_ticks += 1
            self._live_stable_count = 0
            return {"motion": "motion", "blocks": changed_anchor or changed_prev}

        if self._live_in_motion:
            self._live_stable_count += 1
            # A single-tick change (instant text swap) settles after one stable tick.
            needed = 1 if self._live_motion_ticks <= 1 else _SETTLE_TICKS
            if self._live_stable_count >= needed:
                self._live_in_motion = False
                self._live_motion_ticks = 0
                self._live_stable_count = 0
                self._live_anchor_sig = cur_sig
                logger.info("[motion] settled")
                return {"motion": "settled"}
            return {"motion": "motion", "blocks": changed_anchor}

        return {"motion": "no_motion"}

    # gamescope's ConCommand screenshot path sends no screenshot_taken broadcast, so Steam shows no toast and imports nothing.
    async def _capture_base_plane(self, env, screenshot_path: str) -> bool:
        # gamescope's console splits its args on spaces, so capture under a fixed name and rename afterwards.
        capture_path = os.path.join(os.path.dirname(screenshot_path), "base_plane.png")
        for stale in (screenshot_path, capture_path):
            if os.path.exists(stale):
                try:
                    os.remove(stale)
                except OSError as e:
                    logger.warning(f"Could not remove stale screenshot file: {e}")

        gamescopectl = shutil.which("gamescopectl") or "/usr/bin/gamescopectl"
        if not os.path.exists(gamescopectl):
            logger.error("gamescopectl not found - base-plane capture needs Game Mode")
            return False
        proc = None
        try:
            proc = await asyncio.create_subprocess_exec(
                gamescopectl, 'screenshot', capture_path,
                stdout=asyncio.subprocess.DEVNULL, stderr=PIPE,
                env=env,
            )
            _, err = await asyncio.wait_for(proc.communicate(), timeout=2.0)
        except Exception as e:
            logger.error(f"gamescopectl screenshot failed: {e}")
            if proc is not None and proc.returncode is None:
                try:
                    proc.kill()
                except ProcessLookupError:
                    pass
            return False
        if proc.returncode != 0:
            logger.warning(f"gamescopectl screenshot exited with {proc.returncode}: {err.decode(errors='ignore').strip()[-300:]}")
            return False

        # gamescopectl returns before the PNG lands; the IEND trailer marks a complete file.
        for _ in range(100):
            await asyncio.sleep(0.02)
            if _png_complete(capture_path):
                os.replace(capture_path, screenshot_path)
                return True
        logger.warning("base-plane screenshot did not complete within 2s")
        return False

    # mode: "oneshot" {path,base64} | "quick" live hash check | "clean" live frame | "poll" clean, skippable via signature gate
    async def take_screenshot(self, app_name: str = "", mode: str = "oneshot"):
        logger.debug(f"Taking screenshot for app: {app_name} (mode={mode})")
        global _processing_lock
        if mode != "oneshot":
            self._live_last_activity = time.monotonic()

        if _processing_lock:
            logger.info("Screenshot already in progress, skipping")
            raise RuntimeError("Screenshot already in progress")

        # Only spectacle and portal still use the size floor; pipewire checks PNG completeness instead.
        MIN_VALID_SIZE = 30_000
        MAX_ATTEMPTS = 3
        FALLBACK_NUM_BUFFERS = 1

        try:
            _processing_lock = True

            # Phase 1 never touches disk: classify the persistent worker's latest hash.
            if mode == "quick":
                if not self._provider_manager:
                    return {"path": "", "motion": "unavailable"}
                # On a dead helper this stops it and can wait up to 2.5 s, so keep it off the event loop.
                frame = await asyncio.to_thread(self._provider_manager.get_capture_hash)
                if frame is None:
                    if self._provider_manager.get_capture_status() == "unavailable":
                        return {"path": "", "motion": "unavailable"}
                    # Not a single frame yet: the game isn't redrawing, or the stream is locked to the wrong appid.
                    return {"path": "", "motion": "pending", "no_frames": True}
                cur_sig, frame_stamp = frame
                # Same worker frame as the previous tick carries no new information.
                if frame_stamp == self._live_last_frame_stamp:
                    res = {"motion": "pending"}
                else:
                    self._live_last_frame_stamp = frame_stamp
                    res = self._classify_quick_with_sig(cur_sig)
                res["path"] = ""
                ink = self._provider_manager.live_label_ink()
                if ink:
                    res["ink"] = ink
                if self._provider_manager.live_new_text():
                    res["new_text"] = True
                    hint = self._provider_manager.live_new_text_box()
                    if hint:
                        res["new_box"], res["width"], res["height"] = hint
                return res

            # Poll: skip capture+OCR when the game-only signature barely moved since the last capture.
            if mode == "poll":
                if (self._provider_manager and self._provider_manager.capture_live_ready()
                        and self._live_sig_at_capture is not None):
                    frame = self._provider_manager.get_capture_hash()
                    if frame is not None:
                        if len(self._changed_blocks(self._live_sig_at_capture, frame[0])) < _MIN_CHANGED_BLOCKS:
                            return {"path": "", "unchanged": True}
                mode = "clean"

            # Sanitize and default app name
            if not app_name or app_name.strip().lower() == "null":
                app_name = "Decky-Screenshot"
            else:
                app_name = app_name.replace(":", " ").replace("/", " ").strip()

            # Build filename
            os.makedirs(self._screenshotPath, exist_ok=True)
            if mode == "clean":
                # gamescope's console splits paths on spaces, and reuse caps leaked live frames at one file.
                screenshot_path = f"{self._screenshotPath}/live_capture.png"
            else:
                timestamp = datetime.now().strftime("%Y-%m-%d_%H-%M-%S_%f")
                screenshot_path = f"{self._screenshotPath}/{app_name}_{timestamp}.png"
            logger.debug(f"Screenshot path: {screenshot_path}")

            xdg_runtime = find_runtime_dir()

            if mode == "clean":
                if self._provider_manager:
                    # Labels read from a frame the helper did not capture cannot be followed.
                    await asyncio.to_thread(self._provider_manager.wait_capture_live)
                # The pipewire helper serves the newest game-only frame straight from memory.
                if self._provider_manager and self._provider_manager.capture_live_ready():
                    # Raw RGBA lets the Screen AI worker skip PNG decode; cloud OCR gets a compressed PNG made from it.
                    capture_path = screenshot_path
                    compress_for_cloud = self._ocr_provider in ("gemini_vision", "ocrspace")
                    if self._ocr_provider == "googlecloud":
                        # Vision reads JPEG as well as PNG, and the upload is about five times smaller.
                        capture_path = screenshot_path[:-4] + ".jpg"
                    elif self._ocr_provider == "chromescreenai" or compress_for_cloud:
                        capture_path = screenshot_path[:-4] + ".dtraw"
                    res = await asyncio.to_thread(
                        self._provider_manager.capture_live_frame, capture_path
                    )
                    if res:
                        frame_seq, width, height = res
                        prev_sig = self._live_sig_at_capture
                        frame = self._provider_manager.get_capture_hash()
                        cur_sig = frame[0] if frame else None
                        self._live_sig_at_capture = cur_sig
                        result_path = screenshot_path if compress_for_cloud else capture_path
                        # How much of each label's rect still looks as it did when the label was read.
                        same = self._provider_manager.live_label_same()
                        if frame_seq == self._live_last_capture_seq:
                            # The previous OCR deleted the cloud PNG, and a frontend with dirty labels re-reads this frame.
                            if compress_for_cloud and not os.path.exists(screenshot_path):
                                if await asyncio.to_thread(dtraw_to_png, capture_path, screenshot_path, 1) is None:
                                    return {"path": "", "base64": ""}
                            return {"path": result_path, "width": width, "height": height, "unchanged": True, "same": same}
                        encoded = True
                        if compress_for_cloud:
                            # The helper's own PNG is uncompressed, about 3 MB at 1280x800, too much to upload every phase 2.
                            encoded = await asyncio.to_thread(dtraw_to_png, capture_path, screenshot_path, 1) is not None
                        if encoded:
                            self._live_last_capture_seq = frame_seq
                            # Per-block change info lets the frontend ignore OCR noise on pixel-stable areas.
                            changed = self._changed_blocks(prev_sig, cur_sig) if (prev_sig and cur_sig) else None
                            return {"path": result_path, "width": width, "height": height, "changed_blocks": changed, "same": same}
                    logger.warning("pipewire capture failed, falling back to screenshot")

                env = system_binary_env()
                env.setdefault("XDG_RUNTIME_DIR", xdg_runtime)
                ok = await self._capture_base_plane(env, screenshot_path)
                if not ok:
                    return {"path": "", "base64": ""}
                # Live labels never render the image, so ship two ints instead of megabytes of base64.
                width, height = _png_dimensions(screenshot_path)
                if not width or not height:
                    return {"path": "", "base64": ""}
                with open(screenshot_path, "rb") as f:
                    digest = hashlib.md5(f.read()).hexdigest()
                if digest == self._live_last_clean_md5:
                    return {"path": screenshot_path, "width": width, "height": height, "unchanged": True}
                self._live_last_clean_md5 = digest
                frame = await asyncio.to_thread(self._provider_manager.get_capture_hash) if self._provider_manager else None
                self._live_sig_at_capture = frame[0] if frame else None
                # No changed_blocks: composited signatures see our own labels, so occluded areas always look stable and labels turn immortal.
                return {"path": screenshot_path, "width": width, "height": height}

            result = {"path": "", "base64": ""}
            tried = set()
            for _ in range(2):
                if self._capture_backend is None or self._session_env is None:
                    self._session_env = self._load_session_env()
                    logger.info(f"Session env borrowed: XDG_CURRENT_DESKTOP={self._session_env.get('XDG_CURRENT_DESKTOP', '<unset>')}")

                env = os.environ.copy()
                for k, v in self._session_env.items():
                    env.setdefault(k, v)
                env = system_binary_env(env)
                env.setdefault("XDG_RUNTIME_DIR", xdg_runtime)
                env.setdefault("DBUS_SESSION_BUS_ADDRESS", f"unix:path={xdg_runtime}/bus")
                env.setdefault("WAYLAND_DISPLAY", "wayland-0")
                env.setdefault("HOME", DECKY_HOME)

                if self._capture_backend is None:
                    self._capture_backend = await self._select_capture_backend(env)
                # A backend that just failed gets re-probed on the next press, not re-run in the same one.
                if self._capture_backend in tried:
                    break
                tried.add(self._capture_backend)

                if self._capture_backend == "pipewire":
                    result = await self._take_screenshot_pipewire(
                        env, screenshot_path, MAX_ATTEMPTS, FALLBACK_NUM_BUFFERS,
                    )
                elif self._capture_backend == "spectacle":
                    result = await self._take_screenshot_spectacle(env, screenshot_path, MIN_VALID_SIZE)
                elif self._capture_backend == "portal":
                    result = await self._take_screenshot_portal(env, screenshot_path, MIN_VALID_SIZE)
                else:
                    logger.error("No capture backend available for this session")
                    return result

                if result["path"] or self._capture_backend is not None:
                    return result

            return result

        except Exception as e:
            logger.error(f"Screenshot error: {e}")
            logger.error(traceback.format_exc())
            if mode == "quick":
                return {"path": "", "motion": "unavailable"}
            return {"path": "", "base64": ""}

        finally:
            _processing_lock = False

    async def _take_screenshot_pipewire(self, env, screenshot_path, MAX_ATTEMPTS, FALLBACK_NUM_BUFFERS):
        env = dict(env)
        env.update({
            "XDG_SESSION_TYPE": "wayland",
            "GST_PLUGIN_PATH": str(GSTPLUGINSPATH),
            "LD_LIBRARY_PATH": str(DEPSPATH),
        })

        # Pngenc probing
        if self._has_pngenc is None:
            try:
                probe = await asyncio.create_subprocess_exec(
                    '/usr/bin/gst-inspect-1.0', '--exists', 'pngenc',
                    stdout=PIPE, stderr=PIPE, env=env
                )
                await asyncio.wait_for(probe.communicate(), timeout=2.0)
                self._has_pngenc = (probe.returncode == 0)
            except Exception as e:
                logger.warning(f"pngenc probe failed ({e}); using Pillow fallback")
                self._has_pngenc = False
            logger.info(f"GStreamer pngenc available: {self._has_pngenc}")

        if not self._has_pngenc:
            if self._fallback_dims is None:
                self._fallback_dims = await self._probe_fallback_dims(env)
                logger.info(f"Fallback capture dims: {self._fallback_dims}")
            if self._fallback_dims is None:
                logger.error("Cannot run Pillow fallback: pw-dump did not return gamescope's resolution")
                return {"path": "", "base64": ""}

        if self._has_pngenc:
            cmd = ['gst-launch-1.0', '-e', *GAMESCOPE_SOURCE, 'do-timestamp=true', 'num-buffers=5', '!',
                   'videoconvert', '!', 'pngenc', 'snapshot=true', '!', 'filesink', f'location={screenshot_path}']
        else:
            cmd = ['gst-launch-1.0', '-q', '-e', *GAMESCOPE_SOURCE, 'do-timestamp=true', f'num-buffers={FALLBACK_NUM_BUFFERS}', '!',
                   'videoconvert', '!', 'video/x-raw,format=RGB', '!', 'fdsink', 'fd=1']
        logger.debug(f"GStreamer command: {' '.join(cmd)}")

        # Set when pipewire delivered nothing or only a flat frame; gamescopectl then takes the shot instead.
        no_frames = False
        flat_frame = None

        for attempt in range(1, MAX_ATTEMPTS + 1):
            if attempt > 1:
                await asyncio.sleep(0.3)
                logger.info(f"Retrying screenshot capture (attempt {attempt}/{MAX_ATTEMPTS})")

            if self._has_pngenc and os.path.exists(screenshot_path):
                try:
                    os.remove(screenshot_path)
                except OSError as e:
                    logger.warning(f"Could not remove stale screenshot file: {e}")

            proc = await asyncio.create_subprocess_exec(*cmd, stdout=PIPE, stderr=PIPE, env=env)

            timed_out = False
            try:
                out, err = await asyncio.wait_for(proc.communicate(), timeout=1.5)
            except asyncio.TimeoutError:
                timed_out = True
                logger.info(f"Attempt {attempt}: GStreamer timed out after 1.5s, sending SIGINT")
                proc.send_signal(signal.SIGINT)
                try:
                    out, err = await asyncio.wait_for(proc.communicate(), timeout=1)
                except asyncio.TimeoutError:
                    logger.error(f"Attempt {attempt}: GStreamer did not exit within 1s after SIGINT, killing process")
                    proc.kill()
                    out, err = await proc.communicate()

            stderr_output = err.decode().strip()
            if stderr_output:
                logger.debug(f"Attempt {attempt}: GStreamer stderr: {stderr_output}")
            logger.debug(f"Attempt {attempt}: GStreamer return code: {proc.returncode} (timed_out={timed_out})")

            if "target not found" in stderr_output:
                # source node is gone (likely a mode switch), retries won't bring it back
                logger.warning("Pipewire source not found, skipping retries")
                self._capture_backend = None
                break

            if self._has_pngenc:
                size = os.path.getsize(screenshot_path) if os.path.exists(screenshot_path) else 0
                if timed_out and size == 0:
                    # gamescope only pushes frames while the game redraws, so a static screen gives none at all.
                    no_frames = True
                    break
                if size == 0:
                    logger.warning(f"Attempt {attempt}: screenshot file not created")
                    continue
                if not _png_complete(screenshot_path):
                    logger.warning(f"Attempt {attempt}: screenshot truncated ({size} bytes) - retrying")
                    continue

                base64_data = get_base64_image(screenshot_path)
                if not base64_data:
                    logger.warning(f"Attempt {attempt}: base64 encoding failed for {screenshot_path}")
                    continue

                logger.info(f"Screenshot via pipewire ({size} bytes) on attempt {attempt}")
                return {"path": screenshot_path, "base64": base64_data}
            else:
                if timed_out and len(out) == 0:
                    no_frames = True
                    break

                if self._fallback_dims is None:
                    logger.warning(f"Attempt {attempt}: fallback dims unavailable, re-probe needed next call")
                    break

                fw, fh = self._fallback_dims
                expected_bytes = fw * fh * 3
                if len(out) != expected_bytes:
                    if timed_out:
                        # SIGINT cut the frame short, so nothing usable came through.
                        no_frames = True
                        break
                    # Source resolution changed (may be dock/undock) - re-probe and retry
                    logger.warning(f"Attempt {attempt}: raw size {len(out)} != expected {expected_bytes} for {fw}x{fh}; re-probing dims")
                    self._fallback_dims = await self._probe_fallback_dims(env)
                    continue

                frame = out

                if max_channel_stddev(frame, fw, fh) == 0:
                    # A flat frame is either a black screen or a broken stream; gamescopectl below tells which.
                    flat_frame = (frame, fw, fh)
                    break

                try:
                    png_bytes = encode_png_rgb(frame, fw, fh)
                except Exception as e:
                    logger.warning(f"Attempt {attempt}: PNG encode failed: {e}")
                    continue

                with open(screenshot_path, "wb") as f:
                    f.write(png_bytes)
                base64_data = base64.b64encode(png_bytes).decode("utf-8")

                logger.info(f"Screenshot via pipewire ({len(png_bytes)} bytes) on attempt {attempt}")
                return {"path": screenshot_path, "base64": base64_data}

        if no_frames or flat_frame is not None:
            why = "no frames from pipewire" if no_frames else "flat frame from pipewire"
            logger.info(f"{why}, taking a base-plane screenshot instead")
            # Same plain env the live path hands gamescopectl, without the gst library overrides.
            base_env = system_binary_env()
            base_env["XDG_RUNTIME_DIR"] = env.get("XDG_RUNTIME_DIR") or find_runtime_dir()
            if await self._capture_base_plane(base_env, screenshot_path):
                base64_data = get_base64_image(screenshot_path)
                if base64_data:
                    logger.info(f"Screenshot via base-plane ({os.path.getsize(screenshot_path)} bytes)")
                    return {"path": screenshot_path, "base64": base64_data}

        if flat_frame is not None:
            try:
                frame, fw, fh = flat_frame
                png_bytes = encode_png_rgb(frame, fw, fh)
                with open(screenshot_path, "wb") as f:
                    f.write(png_bytes)
                logger.info(f"Accepting flat frame ({len(png_bytes)} bytes) as a black screen")
                return {"path": screenshot_path, "base64": base64.b64encode(png_bytes).decode("utf-8")}
            except Exception as e:
                logger.warning(f"PNG encode of flat frame failed: {e}")

        logger.error(f"Screenshot capture failed after {attempt} attempt(s)")
        self._capture_backend = None
        return {"path": "", "base64": ""}

    async def _take_screenshot_spectacle(self, env, screenshot_path, MIN_VALID_SIZE):
        proc = await asyncio.create_subprocess_exec(
            '/usr/bin/spectacle', '-b', '-n', '-f', '-o', screenshot_path,
            stdout=PIPE, stderr=PIPE, env=env
        )
        try:
            _, err = await asyncio.wait_for(proc.communicate(), timeout=5.0)
        except asyncio.TimeoutError:
            proc.kill()
            await proc.communicate()
            logger.error("spectacle timed out after 5s")
            self._capture_backend = None
            return {"path": "", "base64": ""}

        if proc.returncode != 0 or not os.path.exists(screenshot_path):
            logger.error(f"spectacle failed: rc={proc.returncode} stderr={err.decode(errors='ignore').strip()}")
            self._capture_backend = None
            return {"path": "", "base64": ""}

        size = os.path.getsize(screenshot_path)
        # Small alone can be a dark scene; only a small AND incomplete PNG means the capture broke.
        if size < MIN_VALID_SIZE and not _png_complete(screenshot_path):
            logger.warning(f"spectacle screenshot too small and incomplete ({size} bytes)")
            self._capture_backend = None
            return {"path": "", "base64": ""}

        base64_data = get_base64_image(screenshot_path)
        if not base64_data:
            logger.warning(f"spectacle base64 encoding failed for {screenshot_path}")
            return {"path": "", "base64": ""}

        logger.debug(f"Screenshot saved via spectacle ({size} bytes)")
        return {"path": screenshot_path, "base64": base64_data}

    async def _take_screenshot_portal(self, env, screenshot_path, MIN_VALID_SIZE):
        # Result arrives as a Request.Response signal; start gdbus monitor before issuing the call to avoid a race.
        handle_token = f"deckytr_{int(time.time() * 1000)}"

        # stdbuf -oL: gdbus block-buffers when stdout is a pipe, so the Response signal stays unread until exit.
        monitor = await asyncio.create_subprocess_exec(
            '/usr/bin/stdbuf', '-oL',
            '/usr/bin/gdbus', 'monitor', '--session',
            '--dest', 'org.freedesktop.portal.Desktop',
            stdout=PIPE, stderr=PIPE, env=env
        )

        try:
            options = f"{{'interactive': <false>, 'modal': <false>, 'handle_token': <'{handle_token}'>}}"
            call = await asyncio.create_subprocess_exec(
                '/usr/bin/gdbus', 'call', '--session',
                '--dest', 'org.freedesktop.portal.Desktop',
                '--object-path', '/org/freedesktop/portal/desktop',
                '--method', 'org.freedesktop.portal.Screenshot.Screenshot',
                '', options,
                stdout=PIPE, stderr=PIPE, env=env
            )
            _, call_err = await asyncio.wait_for(call.communicate(), timeout=3.0)
            if call.returncode != 0:
                logger.error(f"portal Screenshot call failed: {call_err.decode(errors='ignore').strip()}")
                self._capture_backend = None
                return {"path": "", "base64": ""}

            uri = None
            deadline = asyncio.get_event_loop().time() + 8.0
            while True:
                remaining = deadline - asyncio.get_event_loop().time()
                if remaining <= 0:
                    break
                try:
                    line = await asyncio.wait_for(monitor.stdout.readline(), timeout=remaining)
                except asyncio.TimeoutError:
                    break
                if not line:
                    break
                s = line.decode(errors='ignore')
                if handle_token not in s or "Response" not in s:
                    continue
                m = re.search(r"'uri':\s*<'(file://[^']+)'>", s)
                if m:
                    uri = m.group(1)
                    break

            if not uri:
                logger.error("portal Screenshot timed out waiting for Response signal")
                self._capture_backend = None
                return {"path": "", "base64": ""}

            src = unquote(urlparse(uri).path)
            shutil.copyfile(src, screenshot_path)
            try:
                os.remove(src)
            except OSError:
                pass

            size = os.path.getsize(screenshot_path)
            if size < MIN_VALID_SIZE and not _png_complete(screenshot_path):
                logger.warning(f"portal screenshot too small and incomplete ({size} bytes)")
                self._capture_backend = None
                return {"path": "", "base64": ""}

            base64_data = get_base64_image(screenshot_path)
            if not base64_data:
                logger.warning(f"portal base64 encoding failed for {screenshot_path}")
                return {"path": "", "base64": ""}

            logger.debug(f"Screenshot saved via portal ({size} bytes)")
            return {"path": screenshot_path, "base64": base64_data}

        finally:
            try:
                monitor.kill()
                await monitor.communicate()
            except Exception:
                pass

    async def saveConfig(self):
        try:
            if not self._settings:
                logger.error("Cannot save config - settings not initialized")
                return False

            results = [
                self._settings.set_setting("target_language", self._target_language),
                self._settings.set_setting("google_api_key", self._google_vision_api_key),
                self._settings.set_setting("input_mode", self._input_mode),
                self._settings.set_setting("input_language", self._input_language),
                self._settings.set_setting("hold_time_translate", self._hold_time_translate),
                self._settings.set_setting("hold_time_dismiss", self._hold_time_dismiss),
                self._settings.set_setting("confidence_threshold", self._confidence_threshold),
                self._settings.set_setting("pause_game_on_overlay", self._pause_game_on_overlay),
                self._settings.set_setting("quick_toggle_enabled", self._quick_toggle_enabled),
            ]
            return all(results)
        except Exception as e:
            logger.error(f"Error saving config: {e}")
            logger.error(traceback.format_exc())
            return False

    async def is_paused(self, pid: int) -> bool:
        try:
            cmd = ["ps", "--pid", str(pid), "-o", "stat="]
            with subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as p:
                stdout, stderr = p.communicate()
                status = stdout.lstrip().decode('utf-8')
                return status.startswith('T')
        except Exception as e:
            logger.error(f"is_paused: Error checking pause status: {e}")
            logger.error(traceback.format_exc())
            return False

    async def pause_game(self, appid: int) -> bool:
        pid = await self.pid_from_appid(appid)
        if not pid:
            logger.warning(f"No process to pause for AppId={appid}")
            return False
        children = get_all_children(pid)
        if not children:
            logger.warning(f"Nothing runs under pid {pid}, the game of AppId={appid} was not found")
            return False
        pids = [pid, *(int(p) for p in children)]
        self._stopped_pids = self._stopped_pids + pids
        stopped = signal_pids(pids, signal.SIGSTOP)
        logger.info(f"Paused AppId={appid}: {stopped} of {len(pids)} processes")
        return stopped > 0

    # Looking the game up again could miss it: by now another app may be in front, or the parent process may be gone.
    async def resume_game(self) -> bool:
        pids, self._stopped_pids = self._stopped_pids, []
        if not pids:
            return False
        resumed = signal_pids(pids, signal.SIGCONT)
        logger.info(f"Resumed the paused game: {resumed} of {len(pids)} processes")
        return resumed > 0

    async def terminate(self, pid: int) -> bool:
        pids = get_all_children(pid)
        if pids:
            command = ["kill", "-SIGTERM"]
            command.extend(pids)
            try:
                return subprocess.run(command, stderr=sys.stderr, stdout=sys.stdout).returncode == 0
            except:
                return False
        else:
            return False

    async def kill(self, pid: int) -> bool:
        pids = get_all_children(pid)
        if pids:
            command = ["kill", "-SIGKILL"]
            command.extend(pids)
            try:
                return subprocess.run(command, stderr=sys.stderr, stdout=sys.stdout).returncode == 0
            except:
                return False
        else:
            return False

    async def pid_from_appid(self, appid: int) -> int:
        pid = ""
        try:
            # Steam starts games through helpers that carry this whole command in their own arguments, so only the program name counts.
            cmd = ["pgrep", "--full", "--oldest", f"^[^ ]*/reaper\\s.*\\bAppId={appid}\\b"]
            with subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as p:
                stdout, stderr = p.communicate()
                pid = stdout.strip()

            if not pid:
                cmd = ["pgrep", "--full", "--oldest", f"GameId={appid}"]
                with subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as p:
                    stdout, stderr = p.communicate()
                    pid = stdout.strip()

            if pid:
                return int(pid)
            else:
                logger.debug(f"No process found for AppId={appid}")
                return 0
        except Exception as e:
            logger.error(f"Error finding pid for AppId={appid}: {e}")
            return 0

    async def appid_from_pid(self, pid: int) -> int:
        logger.debug(f"Looking for AppId with pid={pid}")
        while pid and pid != 1:
            try:
                with open(f"/proc/{pid}/cmdline", "r") as f:
                    args = f.read().split('\0')

                for arg in args:
                    arg = arg.strip()
                    if arg.startswith("AppId="):
                        arg = arg.lstrip("AppId=")
                        if arg:
                            logger.debug(f"Found AppId={arg} for pid={pid}")
                            return int(arg)
            except Exception:
                pass

            try:
                cmd = ["ps", "--pid", str(pid), "-o", "ppid="]
                with subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as p:
                    stdout, _ = p.communicate()
                    strppid = stdout.strip()

                if strppid:
                    pid = int(strppid)
                else:
                    break
            except Exception as e:
                logger.error(f"Error finding parent for pid={pid}: {e}")
                break

        logger.debug(f"No AppId found for pid={pid}")
        return 0

    def _sample_bg_colors(self, image_bytes, text_regions):
        """Sample average background color for each OCR region from the screenshot."""
        try:
            from PIL import Image
            import io
            img = Image.open(io.BytesIO(image_bytes)).convert("RGB")
            img_width, img_height = img.size
            pixels = img.load()

            for region in text_regions:
                r = region.rect
                left = max(0, r.get("left", 0))
                top = max(0, r.get("top", 0))
                right = min(img_width, r.get("right", 0))
                bottom = min(img_height, r.get("bottom", 0))

                if right <= left or bottom <= top:
                    continue

                w = right - left
                h = bottom - top
                step_x = max(1, w // 5)
                step_y = max(1, h // 5)

                total_r, total_g, total_b = 0, 0, 0
                count = 0
                for sy in range(top, bottom, step_y):
                    for sx in range(left, right, step_x):
                        pr, pg, pb = pixels[sx, sy]
                        total_r += pr
                        total_g += pg
                        total_b += pb
                        count += 1

                if count > 0:
                    region.bg_color = [
                        total_r // count,
                        total_g // count,
                        total_b // count
                    ]
        except Exception as e:
            logger.debug(f"Background color sampling failed (non-fatal): {e}")

    async def recognize_text(self, image_data: str):
        if not image_data:
            logger.error("Empty image data for text recognition")
            return []
        if image_data.startswith('data:image'):
            image_data = image_data.split(',', 1)[1]
        return await Plugin._recognize_bytes(self, base64.b64decode(image_data))

    async def _recognize_bytes(self, image_bytes: bytes, source_path: str = None):
        try:
            if not self._provider_manager:
                logger.error("Provider manager not initialized")
                return []

            if self._ocr_provider == "chromescreenai" and not self._provider_manager.is_chromescreenai_downloaded():
                return {"error": "model_not_available", "message": "Chrome Screen AI engine not downloaded.\nDownload it in plugin settings"}

            if self._ocr_provider == "rapidocr" and not self._provider_manager.is_rapidocr_models_downloaded():
                return {"error": "model_not_available", "message": "RapidOCR model not downloaded.\nDownload it in plugin settings"}

            # If using Gemini Vision, set the target language before OCR
            # so it can translate in the same API call
            if self._ocr_provider == "gemini_vision":
                self._provider_manager.set_gemini_target_language(self._target_language)

            start_time = time.time()
            text_regions = await self._provider_manager.recognize_text(
                image_bytes,
                language=self._input_language,
                source_path=source_path,
            )
            logger.info(f"OCR completed in {time.time() - start_time:.2f}s, found {len(text_regions)} regions")

            # Disabled temporarily
            # TODO: Work on it
            # self._sample_bg_colors(image_bytes, text_regions)

            return [region.to_dict() for region in text_regions]

        except NetworkError as e:
            logger.error(f"Network error during OCR: {e}")
            return {"error": "network_error", "message": str(e)}
        except ApiKeyError as e:
            logger.error(f"API key error during OCR: {e}")
            return {"error": "api_key_error", "message": str(e) or "Invalid API key"}
        except RateLimitError as e:
            logger.error(f"Rate limit during OCR: {e}")
            return {"error": "rate_limit_error", "message": str(e)}
        except ModelGoneError as e:
            model = gemini_model_after(str(e))
            logger.warning(f"{e} was shut down, going on with {model}")
            await Plugin.set_setting(self, "gemini_model", model)
            return {"error": "model_not_available", "message": f"{e} was shut down.\nNow using {model}, translate once more"}
        except Exception as e:
            logger.error(f"Text recognition error: {e}")
            logger.error(traceback.format_exc())
            return []

    async def recognize_text_file(self, image_path: str):
        self._live_inflight += 1
        try:
            if not os.path.exists(image_path):
                logger.error(f"Image file does not exist: {image_path}")
                return []

            with open(image_path, 'rb') as f:
                image_bytes = f.read()

            return await Plugin._recognize_bytes(self, image_bytes, source_path=image_path)
        except Exception as e:
            logger.error(f"recognize_text_file error: {e}")
            logger.error(traceback.format_exc())
            return []
        finally:
            self._live_inflight -= 1
            self._live_last_activity = time.monotonic()
            if image_path and os.path.exists(image_path):
                try:
                    os.remove(image_path)
                    logger.debug(f"Deleted temporary screenshot: {image_path}")
                except Exception as cleanup_error:
                    logger.warning(f"Failed to delete temporary screenshot: {cleanup_error}")

    # Sugoi shares the ct2 provider id but caches separately; both cache users need the same resolution.
    def _cache_provider_tier(self):
        cache_provider = (
            "ct2_sugoi"
            if self._translation_provider == "ct2" and self._ct2_model == "sugoi"
            else self._translation_provider
        )
        return cache_provider, PROVIDER_TIERS.get(cache_provider, 0)

    async def _with_ink_words(self, regions, input_lang, target_lang, ask=True, fresh=False):
        """The regions, each with where its words in a colour of their own went in the translation. Never fails: such a word only loses its colour."""
        texts = [marked_text(r) for r in regions]
        marked = list(dict.fromkeys(filter(None, texts)))
        if not marked:
            return regions
        known = {}
        try:
            cache = self._translation_cache if (self._translation_cache_enabled or self._translation_mode == "live") else None
            if cache and not fresh:
                known = await asyncio.to_thread(cache.get_versions, marked, input_lang, target_lang)
            if ask and any(t not in known for t in marked):
                # A label that asks again while its first question is still out waits for that answer.
                async with self._ink_words_lock:
                    if cache and not fresh:
                        known = await asyncio.to_thread(cache.get_versions, marked, input_lang, target_lang)
                    missing = [t for t in marked if t not in known]
                    answers = await self._provider_manager.translate_marked(missing, input_lang, target_lang) if missing else []
                    found = {t: marked_words(a) for t, a in zip(missing, answers) if a}
                    if cache and found:
                        await asyncio.to_thread(cache.put_versions, found, input_lang, target_lang)
                    known.update(found)
        except Exception as e:
            logger.warning(f"Coloured words could not be found in the translation: {e}")
        out = []
        for region, text in zip(regions, texts):
            if text in known:
                words = {}
                for mark, word in zip(region["marks"], known[text]):
                    words.setdefault(mark, []).append(word)
                region = {**region, "inkWords": words}
            out.append(region)
        return out

    async def find_ink_words(self, text_regions, target_language=None, input_language=None):
        """For each region where its coloured words went in the translation, None where no answer came."""
        found = await self._with_ink_words(text_regions, input_language or self._input_language, target_language or self._target_language)
        return [r.get("inkWords") for r in found]

    # Cache-only lookup so live mode can paint cached labels instantly; misses come back with translatedText=None.
    async def translate_cached_only(self, text_regions, target_language=None, input_language=None):
        self._live_inflight += 1
        try:
            if not text_regions:
                return []
            if not (self._translation_cache_enabled or self._translation_mode == "live") or not self._translation_cache:
                return None
            target_lang = target_language or self._target_language
            input_lang = input_language or self._input_language
            cache_provider, provider_tier = self._cache_provider_tier()

            texts = [asked_text(r) for r in text_regions if r.get("translatedText") is None]
            units_by_text = {t: split_units(t, input_lang) for t in texts}
            all_units = list(dict.fromkeys(u for _, units in units_by_text.values() for u in units if u.strip()))
            cached = {}
            if all_units:
                cached = await asyncio.to_thread(
                    self._translation_cache.get_many,
                    all_units, input_lang, target_lang, provider_tier,
                )
            # Answered here, or the label would shimmer while a request brings the same text back.
            cached.update({u: u for u in all_units if not worth_translating(u, input_lang, target_lang)})
            cached = {u: (u if off_script(t, input_lang, target_lang) else t) for u, t in cached.items()}
            out = []
            for r in text_regions:
                c = dict(r)
                if c.get("translatedText") is None:
                    glyph, units = units_by_text[asked_text(c)]
                    # A list is only a hit when every line is, a half-painted label would fill in later
                    if all(u in cached for u in units):
                        c = settle(c, assemble(glyph, units, [cached[u] for u in units]))
                    else:
                        c["translatedText"] = None
                out.append(c)
            return await self._with_ink_words(out, input_lang, target_lang, ask=False)
        except Exception as e:
            logger.error(f"translate_cached_only error: {e}")
            return None
        finally:
            self._live_inflight -= 1
            self._live_last_activity = time.monotonic()

    # fresh: a user retry, which skips cached answers and replaces them with the new result
    async def translate_text(self, text_regions, target_language=None, input_language=None, fresh=False):
        self._live_inflight += 1
        try:
            if not text_regions:
                return []

            target_lang = target_language or self._target_language
            input_lang = input_language or self._input_language

            if not self._provider_manager:
                logger.error("Provider manager not initialized")
                return None

            # If regions already have translatedText (e.g. from Gemini Vision),
            # skip the translation step entirely
            if all(r.get("translatedText") is not None for r in text_regions):
                logger.info(f"Translation skipped: {len(text_regions)} regions already translated by OCR provider")
                if (self._translation_cache_enabled and self._translation_cache
                        and self._ocr_provider == "gemini_vision"):
                    pairs = [(r["text"], r["translatedText"]) for r in text_regions]
                    if any(normalize(s) != normalize(t) for s, t in pairs):
                        await asyncio.to_thread(
                            self._translation_cache.put_many,
                            pairs, input_lang, target_lang,
                            PROVIDER_TIERS.get("gemini_vision", 0), "gemini_vision",
                            replace=fresh,
                        )
                return [{**r, "translatedText": finalize(r["text"], r["translatedText"])} for r in text_regions]

            # Check if CT2 provider has the needed models
            if self._translation_provider == "ct2":
                provider = self._provider_manager.get_translation_provider()
                if provider and not provider.is_available(input_lang, target_lang):
                    if input_lang == "auto":
                        return {"error": "model_not_available", "message": "Offline translation requires a specific source language. Select one in plugin settings"}
                    if self._ct2_model == "sugoi" and (input_lang != "ja" or target_lang != "en"):
                        return {"error": "model_not_available", "message": "Sugoi model only translates Japanese to English. Check languages in plugin settings"}
                    return {"error": "model_not_available", "message": "Offline model not found. Download it in plugin settings"}

            # Only translate regions that don't already have translatedText
            pending_texts = [
                asked_text(region) for region in text_regions
                if region.get("translatedText") is None
            ]
            # A glyph prefix is kept out of the request and each line of a short option list goes in on its own
            units_by_text = {t: split_units(t, input_lang) for t in pending_texts}
            texts_to_translate = list(dict.fromkeys(
                u for _, units in units_by_text.values() for u in units if u.strip() and worth_translating(u, input_lang, target_lang)
            ))

            # Live mode forces the cache on: repeated OCR passes would otherwise re-bill every sentence.
            cache_on = (self._translation_cache_enabled or self._translation_mode == "live") and self._translation_cache is not None
            cache_provider, provider_tier = self._cache_provider_tier()

            cached = {}
            if cache_on and texts_to_translate and not fresh:
                cached = await asyncio.to_thread(
                    self._translation_cache.get_many,
                    texts_to_translate, input_lang, target_lang, provider_tier,
                )

            to_request = [t for t in texts_to_translate if t not in cached]

            start_time = time.time()
            # Asked at the same time as the text itself, so a label does not wait for its colours.
            inked = asyncio.create_task(self._with_ink_words(text_regions, input_lang, target_lang, fresh=fresh))
            requested = await self._provider_manager.translate_text(
                to_request, source_lang=input_lang, target_lang=target_lang
            ) if to_request else []
            elapsed = time.time() - start_time
            logger.info(f"Translation completed in {elapsed:.2f}s, {len(to_request)} new / {len(cached)} cached")
            for i, (src, dst) in enumerate(zip(to_request, requested)):
                logger.debug(f"  [{i}] '{src}' -> '{dst}'")

            # Failed items come back as None
            translated = [(s, t) for s, t in zip(to_request, requested) if t is not None]
            if cache_on and any(normalize(s) != normalize(t) for s, t in translated):
                await asyncio.to_thread(
                    self._translation_cache.put_many,
                    translated, input_lang, target_lang, provider_tier, cache_provider,
                    replace=fresh,
                )

            # A failed item shows its original text.
            failed = {s for s, t in zip(to_request, requested) if t is None}
            result_map = {s: (t if t is not None else s) for s, t in zip(to_request, requested)}
            result_map.update(cached)
            # A translation in the wrong script is no translation, so the text is shown as it was read.
            result_map = {s: (s if off_script(t, input_lang, target_lang) else t) for s, t in result_map.items()}

            await asyncio.wait({inked}, timeout=INK_WORDS_WAIT_LIVE_S if self._translation_mode == "live" else INK_WORDS_WAIT_S)
            translated_regions = []
            for region in inked.result() if inked.done() else text_regions:
                if region.get("translatedText") is not None:
                    translated_regions.append({**region, "translatedText": finalize(region["text"], region["translatedText"])})
                else:
                    glyph, units = units_by_text[asked_text(region)]
                    translated_regions.append({
                        **settle(region, assemble(glyph, units, [result_map.get(u, u) for u in units])),
                        "failed": not failed.isdisjoint(units),
                    })

            logger.debug(f"Returning {len(translated_regions)} translated regions (from {len(text_regions)} input regions)")
            return translated_regions

        except NetworkError as e:
            logger.error(f"Network error during translation: {e}")
            return {"error": "network_error", "message": str(e)}
        except ApiKeyError as e:
            logger.error(f"API key error during translation: {e}")
            return {"error": "api_key_error", "message": str(e) or "Invalid API key"}
        except RateLimitError as e:
            logger.error(f"Rate limit during translation: {e}")
            return {"error": "rate_limit_error", "message": str(e)}
        except Exception as e:
            logger.error(f"Translation error: {e}")
            logger.error(traceback.format_exc())
            return None
        finally:
            self._live_inflight -= 1
            self._live_last_activity = time.monotonic()

    async def shorter_translations(self, pairs, target_language=None, input_language=None):
        """For each [source, translation on screen] the shorter ways to say it, None where no answer came."""
        target_lang = target_language or self._target_language
        input_lang = input_language or self._input_language
        try:
            if not pairs or not self._provider_manager:
                return []
            units_by_text = {s: split_units(s, input_lang) for s, _ in pairs}
            units = list(dict.fromkeys(
                u for _, us in units_by_text.values() for u in us if u.strip() and worth_translating(u, input_lang, target_lang)
            ))
            cache = self._translation_cache if (self._translation_cache_enabled or self._translation_mode == "live") else None
            known = await asyncio.to_thread(cache.get_versions, units, input_lang, target_lang) if cache else {}
            missing = [u for u in units if u not in known]
            if missing:
                answers = await self._provider_manager.translation_versions(missing, input_lang, target_lang)
                fresh = {u: a for u, a in zip(missing, answers) if a is not None}
                logger.info(f"Shorter translations: {len(fresh)} of {len(missing)} asked, {len(known)} cached")
                if cache:
                    await asyncio.to_thread(cache.put_versions, fresh, input_lang, target_lang)
                known.update(fresh)

            out = []
            for source, shown in pairs:
                glyph, us = units_by_text[source]
                asked = [u for u in us if u in units]
                if not asked or any(u not in known for u in asked):
                    out.append([] if not asked else None)
                    continue
                # An option list takes the same choice for all its lines.
                per_unit = [known.get(u) or [u] for u in us]
                whole = [assemble(glyph, us, [v[min(k, len(v) - 1)] for v in per_unit]) for k in range(max(len(v) for v in per_unit))]
                out.append([v for v in usable_shorter(source, shown, whole) if not off_script(v, input_lang, target_lang)])
            return out
        except Exception as e:
            logger.error(f"Shorter translations failed: {e}")
            return None

    async def get_enabled_state(self):
        return await self.get_setting("enabled", True)

    async def get_input_language(self):
        return self._input_language

    async def set_input_language(self, language):
        return await self.set_setting("input_language", language)

    async def get_confidence_threshold(self):
        return self._confidence_threshold

    async def set_confidence_threshold(self, threshold: float):
        return await self.set_setting("confidence_threshold", threshold)

    async def get_pause_game_on_overlay(self):
        return self._pause_game_on_overlay

    async def set_pause_game_on_overlay(self, enabled: bool):
        self._pause_game_on_overlay = enabled
        return await self.set_setting("pause_game_on_overlay", enabled)

    async def get_target_language(self):
        return self._target_language

    async def set_target_language(self, language):
        return await self.set_setting("target_language", language)

    async def get_input_mode(self):
        return self._input_mode

    async def set_input_mode(self, mode):
        return await self.set_setting("input_mode", mode)

    async def clear_translation_cache(self):
        try:
            if not self._translation_cache:
                return {"success": False, "cleared": 0}
            cleared = await asyncio.to_thread(self._translation_cache.clear)
            return {"success": True, "cleared": cleared}
        except Exception as e:
            logger.error(f"Error clearing translation cache: {e}")
            return {"success": False, "error": str(e)}

    async def get_translation_cache_stats(self):
        try:
            if not self._translation_cache:
                return {"entries": 0, "hits": 0, "size_bytes": 0}
            return await asyncio.to_thread(self._translation_cache.stats)
        except Exception as e:
            logger.error(f"Error getting translation cache stats: {e}")
            return {"entries": 0, "hits": 0, "size_bytes": 0}

    async def get_translation_cache_entries(self, limit: int = 300):
        try:
            if not self._translation_cache:
                return []
            return await asyncio.to_thread(self._translation_cache.list_entries, limit)
        except Exception as e:
            logger.error(f"Error getting translation cache entries: {e}")
            return []

    async def delete_translation_cache_entry(self, source_lang, target_lang, source_text):
        try:
            if not self._translation_cache:
                return {"success": False}
            removed = await asyncio.to_thread(
                self._translation_cache.delete_entry, source_lang, target_lang, source_text
            )
            return {"success": True, "removed": removed}
        except Exception as e:
            logger.error(f"Error deleting translation cache entry: {e}")
            return {"success": False, "error": str(e)}

    async def evict_translation_cache(self, source_texts, target_language=None, input_language=None):
        try:
            if not self._translation_cache or not source_texts:
                return {"success": True, "removed": 0}
            input_lang = input_language or self._input_language
            # The cache holds the units a label was split into, not only the label itself
            keys = list(source_texts) + [u for t in source_texts for u in split_units(t, input_lang)[1]]
            removed = await asyncio.to_thread(
                self._translation_cache.delete_many,
                input_lang, target_language or self._target_language, keys,
            )
            logger.info(f"Retry evicted {removed} cached translation(s)")
            return {"success": True, "removed": removed}
        except Exception as e:
            logger.error(f"Error evicting translation cache entries: {e}")
            return {"success": False, "error": str(e)}

    async def add_dictionary_entry(self, source_lang, target_lang, source_text, translation, provider="", note="",
                                   context="", app_id=0, app_name=""):
        try:
            if not self._dictionary:
                return {"success": False}
            await asyncio.to_thread(
                self._dictionary.add, source_lang, target_lang, source_text, translation, provider, note,
                context, app_id, app_name
            )
            return {"success": True}
        except Exception as e:
            logger.error(f"Error adding dictionary entry: {e}")
            return {"success": False, "error": str(e)}

    async def remove_dictionary_entry(self, source_lang, target_lang, source_text):
        try:
            if not self._dictionary:
                return {"success": False}
            removed = await asyncio.to_thread(
                self._dictionary.remove, source_lang, target_lang, source_text
            )
            return {"success": True, "removed": removed}
        except Exception as e:
            logger.error(f"Error removing dictionary entry: {e}")
            return {"success": False, "error": str(e)}

    async def update_dictionary_entry(self, source_lang, target_lang, source_text, translation, note):
        try:
            if not self._dictionary:
                return {"success": False}
            await asyncio.to_thread(
                self._dictionary.update_entry, source_lang, target_lang, source_text, translation, note
            )
            return {"success": True}
        except Exception as e:
            logger.error(f"Error updating dictionary entry: {e}")
            return {"success": False, "error": str(e)}

    async def record_dictionary_review(self, source_lang, target_lang, source_text, knew):
        try:
            if not self._dictionary:
                return {"success": False}
            result = await asyncio.to_thread(
                self._dictionary.record_review, source_lang, target_lang, source_text, bool(knew)
            )
            if result is None:
                return {"success": False}
            return {"success": True, **result}
        except Exception as e:
            logger.error(f"Error recording dictionary review: {e}")
            return {"success": False, "error": str(e)}

    async def set_dictionary_learned(self, source_lang, target_lang, source_text, learned):
        try:
            if not self._dictionary:
                return {"success": False}
            await asyncio.to_thread(
                self._dictionary.set_learned, source_lang, target_lang, source_text, bool(learned)
            )
            return {"success": True}
        except Exception as e:
            logger.error(f"Error setting dictionary learned flag: {e}")
            return {"success": False, "error": str(e)}

    async def get_dictionary_stats(self):
        try:
            if not self._dictionary:
                return None
            return await asyncio.to_thread(self._dictionary.stats)
        except Exception as e:
            logger.error(f"Error getting dictionary stats: {e}")
            return None

    async def export_dictionary(self, fmt="anki", app_id=0):
        try:
            if not self._dictionary:
                return {"success": False}
            text, count = await asyncio.to_thread(self._dictionary.export_text, fmt, app_id)
            home = os.environ.get("DECKY_USER_HOME", getattr(decky_plugin, "DECKY_USER_HOME", "") or "/home/deck")
            docs_dir = os.path.join(home, "Documents")
            created_docs = not os.path.isdir(docs_dir)
            out_dir = os.path.join(docs_dir, "Decky Translator")
            os.makedirs(out_dir, exist_ok=True)
            ext = "txt" if fmt == "anki" else "csv"
            suffix = f"-{int(app_id)}" if app_id else ""
            path = os.path.join(out_dir, f"dictionary-{datetime.now().strftime('%Y-%m-%d')}{suffix}.{ext}")
            with open(path, "w", encoding="utf-8", newline="") as f:
                f.write(text)
            # The plugin runs as root; hand the file to the deck user so it's editable from desktop mode.
            try:
                user = os.environ.get("DECKY_USER", getattr(decky_plugin, "DECKY_USER", "") or "deck")
                pw = pwd.getpwnam(user)
                for p in ([docs_dir] if created_docs else []) + [out_dir, path]:
                    os.chown(p, pw.pw_uid, pw.pw_gid)
            except Exception as e:
                logger.warning(f"Could not chown dictionary export: {e}")
            return {"success": True, "path": path, "count": count}
        except Exception as e:
            logger.error(f"Error exporting dictionary: {e}")
            return {"success": False, "error": str(e)}

    async def get_dictionary_entries(self, limit: int = 50000):
        try:
            if not self._dictionary:
                return []
            return await asyncio.to_thread(self._dictionary.list_entries, limit)
        except Exception as e:
            logger.error(f"Error getting dictionary entries: {e}")
            return []

    async def get_dictionary_keys(self):
        try:
            if not self._dictionary:
                return []
            return await asyncio.to_thread(self._dictionary.saved_keys)
        except Exception as e:
            logger.error(f"Error getting dictionary keys: {e}")
            return []

    async def which_in_dictionary(self, source_lang, target_lang, source_texts):
        try:
            if not self._dictionary:
                return [False] * len(source_texts)
            return await asyncio.to_thread(self._dictionary.contains_many, source_lang, target_lang, source_texts)
        except Exception as e:
            logger.error(f"Error checking dictionary: {e}")
            return [False] * len(source_texts)

    async def clear_dictionary(self):
        try:
            if not self._dictionary:
                return {"success": False, "cleared": 0}
            cleared = await asyncio.to_thread(self._dictionary.clear)
            return {"success": True, "cleared": cleared}
        except Exception as e:
            logger.error(f"Error clearing dictionary: {e}")
            return {"success": False, "error": str(e)}

    async def start_hidraw_monitor(self):
        try:
            if self._hidraw_monitor is None:
                self._hidraw_monitor = HidrawButtonMonitor()

            if self._hidraw_monitor.running:
                hidraw_ok = True
            elif self._hidraw_monitor.start():
                hidraw_ok = True
            else:
                hidraw_ok = False

            # Start evdev monitor for external gamepads
            if EVDEV_AVAILABLE:
                if self._evdev_monitor is None:
                    self._evdev_monitor = EvdevGamepadMonitor()
                if not self._evdev_monitor.running:
                    self._evdev_monitor.start()

            if self._triton_monitor is None:
                self._triton_monitor = TritonHidrawMonitor()
            if not self._triton_monitor.running:
                self._triton_monitor.start()

            if self._custom_monitor is None:
                self._custom_monitor = CustomBindingMonitor(self._merged_controller_buttons)
                self._custom_monitor.set_bindings(self._build_custom_bindings())
            if not self._custom_monitor.running:
                self._custom_monitor.start()

            if hidraw_ok:
                return {"success": True, "message": "Monitor started"}
            else:
                return {"success": False, "error": "Failed to initialize device"}
        except Exception as e:
            logger.error(f"Error starting hidraw monitor: {e}")
            return {"success": False, "error": str(e)}

    async def stop_hidraw_monitor(self):
        try:
            if self._hidraw_monitor:
                self._hidraw_monitor.stop()
            if self._evdev_monitor:
                self._evdev_monitor.stop()
            if self._triton_monitor:
                self._triton_monitor.stop()
            if self._custom_monitor:
                self._custom_monitor.stop()
            return {"success": True, "message": "Monitor stopped"}
        except Exception as e:
            logger.error(f"Error stopping hidraw monitor: {e}")
            return {"success": False, "error": str(e)}

    async def get_hidraw_button_state(self):
        """Get the current complete button state from both monitors.

        Merges button state from hidraw (built-in controller) and evdev
        (external gamepads) via set union.
        """
        try:
            buttons = set()
            any_running = False

            # While calibrating, ignore presses so binding a button doesn't also translate.
            if self._calibrator is not None and getattr(self._calibrator, "running", False):
                return {"success": True, "buttons": []}

            if self._hidraw_monitor and self._hidraw_monitor.running:
                any_running = True
                buttons.update(self._hidraw_monitor.get_button_state())

            if self._evdev_monitor and self._evdev_monitor.running:
                any_running = True
                buttons.update(self._evdev_monitor.get_button_state())

            if self._triton_monitor and self._triton_monitor.running:
                any_running = True
                buttons.update(self._triton_monitor.get_button_state())

            if self._custom_monitor and self._custom_monitor.running:
                any_running = True
                buttons.update(self._custom_monitor.get_button_state())

            if any_running:
                return {"success": True, "buttons": list(buttons)}
            return {"success": False, "buttons": [], "error": "Monitor not running"}
        except Exception as e:
            logger.error(f"Error getting hidraw button state: {e}")
            return {"success": False, "buttons": [], "error": str(e)}

    async def get_hidraw_status(self):
        """Get hidraw and evdev monitor status for diagnostics."""
        try:
            status = {}
            if self._hidraw_monitor:
                status["hidraw"] = self._hidraw_monitor.get_status()
            else:
                status["hidraw"] = {"running": False, "initialized": False}

            if self._evdev_monitor:
                status["evdev"] = self._evdev_monitor.get_status()
            else:
                status["evdev"] = {"running": False, "available": EVDEV_AVAILABLE}

            if self._triton_monitor:
                status["triton"] = self._triton_monitor.get_status()
            else:
                status["triton"] = {"running": False, "initialized": False}

            if self._custom_monitor:
                status["custom"] = self._custom_monitor.get_status()
            else:
                status["custom"] = {"running": False}

            return {"success": True, "status": status}
        except Exception as e:
            logger.error(f"Error getting hidraw status: {e}")
            return {"success": False, "error": str(e)}

    def _build_custom_bindings(self):
        bindings = {}
        if isinstance(self._custom_binding, dict):
            bindings["CUSTOM_SHORTCUT"] = self._custom_binding
        if isinstance(self._pause_custom_binding, dict):
            bindings["CUSTOM_PAUSE"] = self._pause_custom_binding
        if isinstance(self._toggle_custom_binding, dict):
            bindings["CUSTOM_TOGGLE"] = self._toggle_custom_binding
        if isinstance(self._retry_custom_binding, dict):
            bindings["CUSTOM_RETRY"] = self._retry_custom_binding
        return bindings

    def _merged_controller_buttons(self):
        buttons = set()
        try:
            if self._hidraw_monitor and self._hidraw_monitor.running:
                buttons.update(self._hidraw_monitor.get_button_state())
            if self._evdev_monitor and self._evdev_monitor.running:
                buttons.update(self._evdev_monitor.get_button_state())
            if self._triton_monitor and self._triton_monitor.running:
                buttons.update(self._triton_monitor.get_button_state())
        except Exception:
            pass
        return buttons

    async def start_calibration(self):
        try:
            if self._calibrator is None:
                self._calibrator = ButtonCalibrator(self._merged_controller_buttons)
            self._calibrator.start()
            return {"success": True, "phase": "WAITING"}
        except Exception as e:
            logger.error(f"Error starting calibration: {e}")
            return {"success": False, "error": str(e)}

    async def poll_calibration(self):
        try:
            if self._calibrator is None:
                return {"success": False, "phase": "IDLE",
                        "descriptor": None, "label": None, "matched_input_mode": None,
                        "pressed": "", "progress": 0.0}
            return {"success": True, **self._calibrator.get_state()}
        except Exception as e:
            logger.error(f"Error polling calibration: {e}")
            return {"success": False, "phase": "IDLE",
                    "descriptor": None, "label": None, "error": str(e)}

    async def cancel_calibration(self):
        try:
            if self._calibrator:
                self._calibrator.cancel()
            return {"success": True}
        except Exception as e:
            logger.error(f"Error cancelling calibration: {e}")
            return {"success": False, "error": str(e)}

    # -- NLLB model management API --

    async def get_nllb_model_status(self):
        try:
            if not self._provider_manager:
                return {"downloaded": False, "size": 0, "downloading": False, "progress": 0, "error": None}
            return self._provider_manager.get_nllb_model_status()
        except Exception as e:
            logger.error(f"Error getting NLLB model status: {e}")
            return {"downloaded": False, "size": 0, "downloading": False, "progress": 0, "error": str(e)}

    async def download_nllb_model(self):
        try:
            if not self._provider_manager:
                return False
            return self._provider_manager.download_nllb_model()
        except Exception as e:
            logger.error(f"Error starting NLLB model download: {e}")
            return False

    async def delete_nllb_model(self):
        try:
            if not self._provider_manager:
                return False
            return self._provider_manager.delete_nllb_model()
        except Exception as e:
            logger.error(f"Error deleting NLLB model: {e}")
            return False

    async def cancel_nllb_download(self):
        try:
            if self._provider_manager:
                self._provider_manager.cancel_nllb_download()
            return True
        except Exception as e:
            logger.error(f"Error cancelling NLLB download: {e}")
            return False

    async def clear_nllb_model_error(self):
        try:
            if self._provider_manager:
                self._provider_manager.clear_nllb_download_error()
            return True
        except Exception as e:
            logger.error(f"Error clearing NLLB download error: {e}")
            return False

    # -- Sugoi model management API --

    async def get_sugoi_model_status(self):
        try:
            if not self._provider_manager:
                return {"downloaded": False, "size": 0, "downloading": False, "progress": 0, "error": None}
            return self._provider_manager.get_sugoi_model_status()
        except Exception as e:
            logger.error(f"Error getting Sugoi model status: {e}")
            return {"downloaded": False, "size": 0, "downloading": False, "progress": 0, "error": str(e)}

    async def download_sugoi_model(self):
        try:
            if not self._provider_manager:
                return False
            return self._provider_manager.download_sugoi_model()
        except Exception as e:
            logger.error(f"Error starting Sugoi model download: {e}")
            return False

    async def delete_sugoi_model(self):
        try:
            if not self._provider_manager:
                return False
            return self._provider_manager.delete_sugoi_model()
        except Exception as e:
            logger.error(f"Error deleting Sugoi model: {e}")
            return False

    async def cancel_sugoi_download(self):
        try:
            if self._provider_manager:
                self._provider_manager.cancel_sugoi_download()
            return True
        except Exception as e:
            logger.error(f"Error cancelling Sugoi download: {e}")
            return False

    async def clear_sugoi_model_error(self):
        try:
            if self._provider_manager:
                self._provider_manager.clear_sugoi_download_error()
            return True
        except Exception as e:
            logger.error(f"Error clearing Sugoi download error: {e}")
            return False

    # -- Chrome Screen AI download API --

    async def get_chromescreenai_status(self):
        try:
            if not self._provider_manager:
                return {"downloaded": False, "size": 0, "approx_size_mb": 120,
                        "downloading": False, "progress": 0, "error": None}
            return self._provider_manager.get_chromescreenai_status()
        except Exception as e:
            logger.error(f"Error getting Chrome Screen AI status: {e}")
            return {"downloaded": False, "size": 0, "approx_size_mb": 120,
                    "downloading": False, "progress": 0, "error": str(e)}

    async def download_chromescreenai(self):
        try:
            if not self._provider_manager:
                return False
            return self._provider_manager.download_chromescreenai()
        except Exception as e:
            logger.error(f"Error starting Chrome Screen AI download: {e}")
            return False

    async def cancel_chromescreenai_download(self):
        try:
            if self._provider_manager:
                self._provider_manager.cancel_chromescreenai_download()
            return True
        except Exception as e:
            logger.error(f"Error cancelling Chrome Screen AI download: {e}")
            return False

    async def clear_chromescreenai_error(self):
        try:
            if self._provider_manager:
                self._provider_manager.clear_chromescreenai_error()
            return True
        except Exception as e:
            logger.error(f"Error clearing Chrome Screen AI error: {e}")
            return False

    async def delete_chromescreenai(self):
        try:
            if not self._provider_manager:
                return False
            return self._provider_manager.delete_chromescreenai()
        except Exception as e:
            logger.error(f"Error deleting Chrome Screen AI files: {e}")
            return False

    async def update_chromescreenai(self):
        try:
            if not self._provider_manager:
                return {"ok": False, "error": "Backend is not ready"}
            live_active = self._live_watchdog_task is not None and not self._live_watchdog_task.done()
            if _processing_lock or live_active:
                return {"ok": False, "error": "Finish the current translation first"}
            if not self._provider_manager.update_chromescreenai():
                return {"ok": False, "error": "A download is already running"}
            self._screenai_update_task = asyncio.create_task(self._resume_screenai_after_update())
            return {"ok": True}
        except Exception as e:
            logger.error(f"Error starting Chrome Screen AI update: {e}")
            return {"ok": False, "error": str(e)}

    # The download runs in its own thread and must not touch the provider; bring the worker back from the loop.
    async def _resume_screenai_after_update(self):
        for _ in range(14400):
            await asyncio.sleep(0.5)
            status = self._provider_manager.get_chromescreenai_status() if self._provider_manager else {}
            if not status.get("downloading"):
                break
        if self._provider_manager:
            await asyncio.to_thread(self._provider_manager.resume_chromescreenai_worker)

    # -- RapidOCR model download API --

    async def get_rapidocr_models_status(self):
        try:
            if not self._provider_manager:
                return {"downloaded": False, "size": 0, "approx_size_mb": 75,
                        "downloading": False, "progress": 0, "error": None}
            return self._provider_manager.get_rapidocr_models_status()
        except Exception as e:
            logger.error(f"Error getting RapidOCR models status: {e}")
            return {"downloaded": False, "size": 0, "approx_size_mb": 75,
                    "downloading": False, "progress": 0, "error": str(e)}

    async def download_rapidocr_models(self):
        try:
            if not self._provider_manager:
                return False
            return self._provider_manager.download_rapidocr_models()
        except Exception as e:
            logger.error(f"Error starting RapidOCR models download: {e}")
            return False

    async def cancel_rapidocr_models_download(self):
        try:
            if self._provider_manager:
                self._provider_manager.cancel_rapidocr_models_download()
            return True
        except Exception as e:
            logger.error(f"Error cancelling RapidOCR models download: {e}")
            return False

    async def clear_rapidocr_models_error(self):
        try:
            if self._provider_manager:
                self._provider_manager.clear_rapidocr_models_error()
            return True
        except Exception as e:
            logger.error(f"Error clearing RapidOCR models error: {e}")
            return False

    async def delete_rapidocr_models(self):
        try:
            if not self._provider_manager:
                return False
            return self._provider_manager.delete_rapidocr_models()
        except Exception as e:
            logger.error(f"Error deleting RapidOCR models: {e}")
            return False

    async def _main(self):
        logger.info("Plugin initialization started")
        try:
            self._settings = SettingsManager(
                name="decky-translator-settings",
                settings_directory=settingsDir
            )
            self._settings.read()

            def load_setting(key, default):
                saved = self._settings.get_setting(key)
                if saved is not None:
                    return saved
                self._settings.set_setting(key, default)
                return default

            # Load basic settings
            self._target_language = load_setting("target_language", self._target_language)
            self._input_language = load_setting("input_language", self._input_language)
            self._input_mode = load_setting("input_mode", self._input_mode)
            self._hold_time_translate = load_setting("hold_time_translate", self._hold_time_translate)
            self._hold_time_dismiss = load_setting("hold_time_dismiss", self._hold_time_dismiss)
            if self._settings.get_setting("custom_recognition_settings", False):
                self._confidence_threshold = load_setting("confidence_threshold", self._confidence_threshold)
            self._pause_game_on_overlay = load_setting("pause_game_on_overlay", self._pause_game_on_overlay)
            self._quick_toggle_enabled = load_setting("quick_toggle_enabled", self._quick_toggle_enabled)
            self._translation_mode = load_setting("translation_mode", self._translation_mode)
            self._translation_cache_enabled = bool(
                load_setting("translation_cache_enabled", self._translation_cache_enabled)
            )
            self._custom_binding = self._settings.get_setting("custom_binding", None)
            self._pause_custom_binding = self._settings.get_setting("pause_custom_binding", None)
            self._toggle_custom_binding = self._settings.get_setting("toggle_custom_binding", None)
            self._retry_custom_binding = self._settings.get_setting("retry_custom_binding", None)

            os.makedirs(self._screenshotPath, exist_ok=True)

            def load_api_key(name):
                raw = self._settings.get_setting(name, "")
                cleaned = _clean_api_key(raw)
                if cleaned != raw:
                    logger.warning(
                        f"{name} contained whitespace or invisible characters, "
                        f"cleaned (len {len(raw)} -> {len(cleaned)})"
                    )
                    self._settings.set_setting(name, cleaned)
                if cleaned:
                    logger.info(f"{name} loaded (len={len(cleaned)})")
                return cleaned

            google_api_key = load_api_key("google_api_key")
            if google_api_key:
                self._google_vision_api_key = google_api_key
                self._google_translate_api_key = google_api_key

            gemini_api_key = load_api_key("gemini_api_key")
            if gemini_api_key:
                self._gemini_api_key = gemini_api_key
            self._gemini_model = self._settings.get_setting("gemini_model", GEMINI_DEFAULT_MODEL)

            saved_ocr_provider = self._settings.get_setting("ocr_provider")
            if saved_ocr_provider is not None:
                self._chosen_ocr_provider = saved_ocr_provider
            else:
                self._settings.set_setting("ocr_provider", self._chosen_ocr_provider)

            # One-shot migration of the old rapidocr default to chromescreenai
            if not self._settings.get_setting("default_ocr_provider_migrated_v1", False):
                if saved_ocr_provider == "rapidocr":
                    self._chosen_ocr_provider = "chromescreenai"
                    self._settings.set_setting("ocr_provider", "chromescreenai")
                    logger.info("Migrated default OCR provider rapidocr -> chromescreenai")
                self._settings.set_setting("default_ocr_provider_migrated_v1", True)

            self._ocr_provider = self._ocr_provider_for_mode()
            self._use_free_providers = (self._ocr_provider != "googlecloud")

            # Load translation provider
            saved_translation_provider = self._settings.get_setting("translation_provider")
            if saved_translation_provider is not None:
                self._translation_provider = saved_translation_provider
            else:
                if self._chosen_ocr_provider == "googlecloud":
                    self._translation_provider = "googlecloud"
                else:
                    self._translation_provider = "freegoogle"
                self._settings.set_setting("translation_provider", self._translation_provider)

            # Set up CT2 translation models directories
            ct2_models_dir = os.path.join(settingsDir, "decky-translator", "models", "nllb")
            os.makedirs(ct2_models_dir, exist_ok=True)
            sugoi_models_dir = os.path.join(settingsDir, "decky-translator", "models", "sugoi")
            os.makedirs(sugoi_models_dir, exist_ok=True)

            # Same parent as NLLB so both share the plugin uninstall lifecycle.
            screenai_models_dir = os.path.join(settingsDir, "decky-translator", "models")
            os.makedirs(screenai_models_dir, exist_ok=True)

            # RapidOCR models download into the same parent dir as NLLB and
            # Chrome Screen AI so they all persist across plugin updates.
            rapidocr_models_dir = os.path.join(settingsDir, "decky-translator", "models")
            os.makedirs(rapidocr_models_dir, exist_ok=True)

            try:
                self._translation_cache = TranslationCache(
                    os.path.join(settingsDir, "translation_cache.db")
                )
            except Exception as e:
                logger.error(f"Failed to open translation cache, continuing without it: {e}")
                self._translation_cache = None

            try:
                self._dictionary = Dictionary(
                    os.path.join(settingsDir, "decky-translator-dictionary.db")
                )
            except Exception as e:
                logger.error(f"Failed to open dictionary, continuing without it: {e}")
                self._dictionary = None

            # Initialize provider manager
            self._provider_manager = ProviderManager()
            self._provider_manager.configure(
                use_free_providers=self._use_free_providers,
                google_api_key=google_api_key,
                gemini_api_key=gemini_api_key,
                ocr_provider=self._ocr_provider,
                translation_provider=self._translation_provider,
                ct2_models_dir=ct2_models_dir,
                sugoi_models_dir=sugoi_models_dir,
                screenai_models_dir=screenai_models_dir,
                rapidocr_models_dir=rapidocr_models_dir,
            )
            # One pRPC call in a thread, so the Engines page already knows about a newer build when it opens.
            self._provider_manager.schedule_chromescreenai_update_check()

            # Load and apply RapidOCR-specific settings
            if self._settings.get_setting("custom_recognition_settings", False):
                self._rapidocr_confidence = load_setting("rapidocr_confidence", self._rapidocr_confidence)
                self._rapidocr_box_thresh = load_setting("rapidocr_box_thresh", self._rapidocr_box_thresh)
                self._rapidocr_unclip_ratio = load_setting("rapidocr_unclip_ratio", self._rapidocr_unclip_ratio)
            self._rapidocr_persistent_mode = bool(
                load_setting("rapidocr_persistent_mode", self._rapidocr_persistent_mode)
            )
            self._chromescreenai_persistent_mode = bool(
                load_setting("chromescreenai_persistent_mode", self._chromescreenai_persistent_mode)
            )
            self._ct2_persistent_mode = bool(
                load_setting("ct2_persistent_mode", self._ct2_persistent_mode)
            )
            self._ct2_model = load_setting("ct2_model", self._ct2_model)
            self._provider_manager.set_ct2_model(self._ct2_model)
            self._provider_manager.set_rapidocr_confidence(self._rapidocr_confidence)
            self._provider_manager.set_rapidocr_box_thresh(self._rapidocr_box_thresh)
            self._provider_manager.set_rapidocr_unclip_ratio(self._rapidocr_unclip_ratio)
            # Only spin up the worker if the plugin is enabled right now;
            # the preference is always stored so re-enable can pick it up.
            plugin_enabled_at_boot = self._settings.get_setting("enabled", True)
            self._provider_manager.set_rapidocr_persistent_mode(
                self._rapidocr_persistent_mode,
                apply_to_provider=plugin_enabled_at_boot,
            )
            self._provider_manager.set_chromescreenai_persistent_mode(
                self._chromescreenai_persistent_mode,
                apply_to_provider=plugin_enabled_at_boot
                                  and self._ocr_provider == "chromescreenai",
            )
            self._provider_manager.set_ct2_persistent_mode(
                self._ct2_persistent_mode,
                apply_to_provider=plugin_enabled_at_boot
                                  and self._translation_provider == "ct2",
            )

            # Apply debug_mode log level
            if self._settings.get_setting("debug_mode", False):
                logger.setLevel(logging.DEBUG)
                logger.debug("Debug logging enabled")

            provider_status = self._provider_manager.get_provider_status()
            logger.info(f"Initialized - OCR: {provider_status.get('ocr_provider', '?')}, "
                        f"Translation: {provider_status.get('translation_provider', '?')}, "
                        f"Target lang: {self._target_language}")

            # Start hidraw button monitor
            self._hidraw_monitor = HidrawButtonMonitor()
            if self._hidraw_monitor.start():
                logger.info("Hidraw button monitor started")
            else:
                logger.info("Hidraw button monitor not started")

            # Start evdev monitor for external gamepads
            if EVDEV_AVAILABLE:
                self._evdev_monitor = EvdevGamepadMonitor()
                if self._evdev_monitor.start():
                    logger.info("Evdev gamepad monitor started")
                else:
                    logger.warning("Failed to start evdev gamepad monitor")
            else:
                logger.info("evdev not available, external gamepad support disabled")

            self._triton_monitor = TritonHidrawMonitor()
            if self._triton_monitor.start():
                logger.info("Triton hidraw monitor started")
            else:
                logger.info("Triton hidraw monitor not started")

            self._custom_monitor = CustomBindingMonitor(self._merged_controller_buttons)
            self._custom_monitor.set_bindings(self._build_custom_bindings())
            self._custom_monitor.start()
            logger.info("Custom binding monitor started")

        except Exception as e:
            logger.error(f"Error during initialization: {e}")
            logger.error(traceback.format_exc())
        return

    async def _unload(self):
        logger.info("Unloading plugin")
        try:
            # Goes first: Decky kills the plugin after 5 s, and nothing could unfreeze the game after that.
            await self.resume_game()

            task = self._live_watchdog_task
            self._live_watchdog_task = None
            if task:
                task.cancel()
            if self._screenai_update_task:
                self._screenai_update_task.cancel()
                self._screenai_update_task = None

            if self._provider_manager:
                self._provider_manager.shutdown()

            for name in ("live_capture.png", "live_capture.jpg", "live_capture.dtraw", "base_plane.png"):
                try:
                    os.remove(f"{self._screenshotPath}/{name}")
                except OSError:
                    pass

            if self._translation_cache:
                self._translation_cache.close()
                self._translation_cache = None

            if self._dictionary:
                self._dictionary.close()
                self._dictionary = None

            if self._evdev_monitor:
                self._evdev_monitor.stop()
                self._evdev_monitor = None

            if self._triton_monitor:
                self._triton_monitor.stop()
                self._triton_monitor = None

            if self._custom_monitor:
                self._custom_monitor.stop()
                self._custom_monitor = None

            if self._hidraw_monitor:
                self._hidraw_monitor.stop()
                self._hidraw_monitor = None

            std_out_file.close()
            std_err_file.close()
        except Exception as e:
            logger.error(f"Error during plugin unload: {e}")
            logger.error(traceback.format_exc())
        return