# providers/capture_provider.py - persistent gst-launch worker feeding 64x64 frames for the live-mode motion gate; no PyGObject, its buffer extraction corrupted the glibc heap

import glob
import logging
import os
import signal
import subprocess
import threading
from typing import Optional, Tuple

logger = logging.getLogger(__name__)

# Separate from the screenshot dir so a stale frame never gets mistaken for an OCR capture.
_CAPTURE_DIR = "/tmp/decky-translator-capture"

_W = 64
_H = 64
_FRAME_BYTES = _W * _H

# 16x16 grid of 4x4-px block means catches localized changes (a text swap) that a global hash averages away.
_GRID = 16
_BLOCK = _W // _GRID


def find_runtime_dir() -> str:
    """Runtime dir of the gamescope session user; the plugin process itself runs as root."""
    candidates = []
    env_dir = os.environ.get("XDG_RUNTIME_DIR")
    if env_dir:
        candidates.append(env_dir)
    candidates.extend(sorted(glob.glob("/run/user/*")))
    for socket_name in ("gamescope-0", "pipewire-0"):
        for d in candidates:
            if os.path.exists(os.path.join(d, socket_name)):
                return d
    return "/run/user/1000"


def system_binary_env(env=None) -> dict:
    """Environment for programs of the distro: Decky's own library path breaks those that need a newer libstdc++."""
    env = dict(os.environ if env is None else env)
    for k in ("LD_LIBRARY_PATH", "LD_PRELOAD", "PYTHONHOME", "PYTHONPATH", "_MEIPASS", "_MEIPASS2"):
        env.pop(k, None)
    if env.get("LD_LIBRARY_PATH_ORIG"):
        env["LD_LIBRARY_PATH"] = env["LD_LIBRARY_PATH_ORIG"]
    return env


# dont-fallback keeps a webcam out, linger keeps the stream alive while the session manager loses sight of gamescope.
GAMESCOPE_SOURCE = ["pipewiresrc", "target-object=gamescope", "stream-properties=props,node.dont-fallback=(string)true,node.linger=(string)true"]


class CaptureProvider:
    """Long-lived gst-launch pipeline; block signatures served from disk on demand."""

    def __init__(self):
        self._persistent_mode = False
        self._proc: Optional[subprocess.Popen] = None
        self._lock = threading.Lock()
        # Sticky: once we know the worker can't start or keeps dying, stop trying every call.
        self._unavailable_reason: Optional[str] = None
        self._consecutive_misses = 0
        self._worker_exits = 0
        self._max_worker_exits = 3

    def _build_env(self) -> dict:
        env = system_binary_env()
        env["XDG_RUNTIME_DIR"] = find_runtime_dir()
        env["XDG_SESSION_TYPE"] = "wayland"
        env.setdefault("HOME", os.environ.get("HOME", "/home/deck"))
        return env

    def _is_alive(self) -> bool:
        proc = self._proc
        return proc is not None and proc.poll() is None

    def _start_stderr_drainer(self, proc: subprocess.Popen) -> None:
        def drain():
            try:
                stream = proc.stderr
                if stream is None:
                    return
                for raw in iter(stream.readline, b''):
                    if not raw:
                        break
                    try:
                        line = raw.decode('utf-8', errors='replace').rstrip()
                    except Exception:
                        continue
                    if line:
                        logger.warning(f"[capture] gst-launch stderr: {line}")
            except Exception:
                pass

        threading.Thread(target=drain, daemon=True).start()

    def set_persistent_mode(self, enabled: bool) -> None:
        enabled = bool(enabled)
        if enabled == self._persistent_mode:
            return
        self._persistent_mode = enabled
        logger.info(f"[capture] persistent mode: {enabled}")
        if enabled:
            threading.Thread(target=self._warmup, daemon=True).start()
        else:
            self.stop_worker()

    def _warmup(self) -> None:
        if self._persistent_mode:
            self.start_worker()

    def _purge_capture_dir(self) -> None:
        try:
            for f in glob.glob(os.path.join(_CAPTURE_DIR, "frame_*.raw")):
                try:
                    os.remove(f)
                except OSError:
                    pass
        except Exception:
            pass

    def start_worker(self) -> bool:
        with self._lock:
            if not self._persistent_mode:
                return False
            if self._is_alive():
                return True
            if self._unavailable_reason is not None:
                return False

            os.makedirs(_CAPTURE_DIR, exist_ok=True)
            self._purge_capture_dir()

            cmd = [
                'gst-launch-1.0', '-q',
                *GAMESCOPE_SOURCE, 'do-timestamp=true', '!',
                'videoconvert', '!',
                'videorate', '!',
                'video/x-raw,framerate=30/1', '!',
                'videoscale', '!',
                f'video/x-raw,format=GRAY8,width={_W},height={_H}', '!',
                'multifilesink',
                f'location={_CAPTURE_DIR}/frame_%05d.raw',
                'max-files=3',
                'index=0',
            ]
            logger.info("[capture] starting persistent gst-launch")
            try:
                self._proc = subprocess.Popen(
                    cmd,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.PIPE,
                    env=self._build_env(),
                )
            except Exception as e:
                self._unavailable_reason = f"spawn failed: {e}"
                logger.error(f"[capture] {self._unavailable_reason}")
                self._proc = None
                return False

            self._start_stderr_drainer(self._proc)
            self._consecutive_misses = 0
            return True

    def stop_worker(self) -> None:
        with self._lock:
            proc = self._proc
            self._proc = None
            self._unavailable_reason = None
            self._consecutive_misses = 0
            self._worker_exits = 0
            if proc is None:
                self._purge_capture_dir()
                return
            try:
                if proc.poll() is None:
                    proc.send_signal(signal.SIGINT)
                    try:
                        proc.wait(timeout=2)
                    except subprocess.TimeoutExpired:
                        proc.terminate()
                        try:
                            proc.wait(timeout=1)
                        except subprocess.TimeoutExpired:
                            proc.kill()
                            try:
                                proc.wait(timeout=1)
                            except subprocess.TimeoutExpired:
                                pass
            except Exception as e:
                logger.warning(f"[capture] stop error: {e}")
            for f in (proc.stdout, proc.stderr):
                try:
                    if f:
                        f.close()
                except Exception:
                    pass
            self._purge_capture_dir()
            logger.debug("[capture] persistent gst-launch stopped")

    def get_status(self) -> str:
        """'ok' = frames flowing, 'pending' = still warming up, 'unavailable' = gave up."""
        if self._unavailable_reason is not None:
            return "unavailable"
        if not self._persistent_mode:
            return "unavailable"
        return "ok" if self._consecutive_misses == 0 else "pending"

    def get_hash(self) -> Optional[Tuple[bytes, int]]:
        """Return (256-byte block-mean signature, frame stamp) for the newest frame, or None."""
        if not self._persistent_mode:
            return None
        if self._unavailable_reason is not None:
            return None
        proc = self._proc
        if proc is None or proc.poll() is not None:
            # A gst-launch that keeps dying would otherwise respawn on every tick.
            if proc is not None:
                self._worker_exits += 1
                if self._worker_exits >= self._max_worker_exits:
                    self._unavailable_reason = f"gst-launch exited {self._worker_exits} times"
                    logger.warning(f"[capture] {self._unavailable_reason}")
                    return None
                logger.warning(f"[capture] gst-launch exited with {proc.returncode}, restarting")
            if not self.start_worker():
                return None

        try:
            files = glob.glob(os.path.join(_CAPTURE_DIR, "frame_*.raw"))
            if not files:
                # No frame yet means the game isn't redrawing, not a broken worker.
                self._consecutive_misses += 1
                return None
            # Newest by mtime: multifilesink cycles through filenames, so numeric order lies.
            latest = max(files, key=os.path.getmtime)
            # mtime identifies the frame so fast callers can skip re-reads of the same one.
            stamp = os.stat(latest).st_mtime_ns
            with open(latest, 'rb') as f:
                data = f.read()
            if len(data) < _FRAME_BYTES:
                # Likely caught mid-write; the caller retries next tick.
                return None
            self._consecutive_misses = 0
            self._worker_exits = 0
            return _block_means_64x64(data), stamp
        except Exception as e:
            logger.debug(f"[capture] hash failed: {e}")
            return None


def _block_means_64x64(data: bytes) -> bytes:
    means = bytearray(_GRID * _GRID)
    idx = 0
    for by in range(_GRID):
        block_top = by * _BLOCK * _W
        for bx in range(_GRID):
            off = block_top + bx * _BLOCK
            total = 0
            for row in range(_BLOCK):
                start = off + row * _W
                total += data[start] + data[start + 1] + data[start + 2] + data[start + 3]
            means[idx] = total >> 4
            idx += 1
    return bytes(means)
