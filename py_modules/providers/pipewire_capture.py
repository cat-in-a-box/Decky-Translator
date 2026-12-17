# Wraps the dt-pw-capture helper: game-only frames via focus_appid, block signatures for the motion gate, full frames on demand.

import base64
import logging
import os
import subprocess
import threading
import time
from collections import deque
from typing import Dict, List, Optional, Tuple

from .capture_provider import find_runtime_dir, system_binary_env

logger = logging.getLogger(__name__)

# The helper's stdin line buffer and label table are sized for this many.
MAX_LABELS = 160


def _pairs(fields: List[str]) -> Dict[int, int]:
    return {int(fields[i]): int(fields[i + 1]) for i in range(0, len(fields) - 1, 2)}


def _looks(fields: List[str]) -> Dict[int, list]:
    """{id: [background, text colour or None, flat, [left, right, down] of even background or None]}, without the labels the helper could not sample."""
    out = {}
    for i in range(0, len(fields) - 6, 7):
        if fields[i + 1] != "-":
            reach = [int(v) for v in fields[i + 4:i + 7]]
            out[int(fields[i])] = [fields[i + 1], None if fields[i + 2] == "-" else fields[i + 2], fields[i + 3] == "1",
                                   None if reach[0] < 0 else reach]
    return out


class PipewireCaptureProvider:
    def __init__(self, plugin_dir: str = ""):
        self._plugin_dir = plugin_dir or os.environ.get(
            "DECKY_PLUGIN_DIR",
            "/home/deck/homebrew/plugins/decky-translator",
        )
        self._proc: Optional[subprocess.Popen] = None
        self._lock = threading.Lock()
        self._appid = 0
        self._sig: Optional[Tuple[bytes, int]] = None
        self._frame_seq = 0
        self._dims = (0, 0)
        self._locked = False
        self._ready = False
        self._capture_event = threading.Event()
        self._capture_result: Optional[Tuple[int, int, int]] = None
        self._ink: Dict[int, int] = {}
        self._same: Dict[int, int] = {}
        self._label_looks: Dict[int, list] = {}
        self._backdrop: Optional[list] = None
        self._new_text = False
        self._new_box: Optional[List[int]] = None
        self._sync_event = threading.Event()
        self._sync_seq = 0
        self._sync_result: Optional[Dict[int, int]] = None
        self._was_started = False
        self._started_at = 0.0
        self._stderr_tail = deque(maxlen=5)
        self._stderr_thread = None

    def _binary_path(self) -> str:
        return os.path.join(self._plugin_dir, "bin", "dt-pw-capture")

    def start(self, appid: int = 0) -> bool:
        with self._lock:
            if self._proc is not None and self._proc.poll() is None:
                return True
            binp = self._binary_path()
            if not os.path.exists(binp):
                logger.info("[pwcap] helper binary not present, using legacy capture")
                return False
            env = system_binary_env()
            env["XDG_RUNTIME_DIR"] = find_runtime_dir()
            self._appid = int(appid or 0)
            self._sig = None
            self._frame_seq = 0
            self._dims = (0, 0)
            self._locked = False
            self._ready = False
            self._ink = {}
            self._same = {}
            try:
                os.chmod(binp, 0o755)
            except OSError:
                pass
            try:
                self._proc = subprocess.Popen(
                    [binp, "--appid", str(self._appid)],
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    env=env,
                )
            except Exception as e:
                logger.error(f"[pwcap] spawn failed: {e}")
                self._proc = None
                return False
            self._was_started = True
            self._started_at = time.monotonic()
            self._stderr_tail.clear()
            threading.Thread(target=self._read_stdout, args=(self._proc,), daemon=True).start()
            self._stderr_thread = threading.Thread(target=self._read_stderr, args=(self._proc,), daemon=True)
            self._stderr_thread.start()
            logger.info(f"[pwcap] helper started (appid={self._appid})")
            return True

    def _read_stdout(self, proc: subprocess.Popen) -> None:
        try:
            for raw in iter(proc.stdout.readline, b""):
                line = raw.decode("utf-8", errors="replace").rstrip()
                # Keep draining a replaced helper's pipe, but its lines must not touch the new one's state.
                if self._proc is not proc:
                    continue
                if line.startswith("SIG "):
                    parts = line.split(" ", 3)
                    if len(parts) == 4:
                        try:
                            self._sig = (bytes.fromhex(parts[3]), int(parts[1]))
                            self._frame_seq = int(parts[2])
                        except ValueError:
                            pass
                elif line.startswith("INK "):
                    try:
                        self._ink = _pairs(line.split(" ")[3:])
                    except ValueError:
                        pass
                elif line.startswith("SAME "):
                    try:
                        self._same = _pairs(line.split(" ")[2:])
                    except ValueError:
                        pass
                elif line.startswith("NEW "):
                    parts = line.split(" ")
                    # Without a cell count the helper takes its last report back.
                    self._new_text = len(parts) > 2
                    try:
                        box = [int(v) for v in parts[3:7]]
                    except ValueError:
                        box = []
                    self._new_box = box if len(box) == 4 and box[2] > box[0] and box[3] > box[1] else None
                elif line.startswith("LOOK "):
                    try:
                        self._label_looks = _looks(line.split(" ")[2:])
                    except ValueError:
                        pass
                elif line.startswith("BACK "):
                    parts = line.split(" ")
                    try:
                        self._backdrop = [int(parts[1]), int(parts[2]), base64.b64encode(bytes.fromhex(parts[3])).decode()]
                    except (ValueError, IndexError):
                        self._backdrop = None
                elif line.startswith("SYNCED "):
                    parts = line.split(" ")
                    try:
                        if int(parts[1]) == self._sync_seq:
                            self._ink = _pairs(parts[3:])
                            self._sync_result = self._ink
                            self._sync_event.set()
                    except (ValueError, IndexError):
                        pass
                elif line.startswith("READY "):
                    parts = line.split(" ")
                    if len(parts) >= 4:
                        self._dims = (int(parts[1]), int(parts[2]))
                        self._locked = parts[3] == "1"
                        self._ready = True
                        logger.info(f"[pwcap] ready {self._dims[0]}x{self._dims[1]} locked={self._locked}")
                elif line.startswith("SAVED "):
                    parts = line.split(" ", 4)
                    if len(parts) == 5:
                        try:
                            self._capture_result = (int(parts[1]), int(parts[2]), int(parts[3]))
                        except ValueError:
                            self._capture_result = None
                        self._capture_event.set()
                elif line.startswith("ERR"):
                    logger.warning(f"[pwcap] {line}")
                    self._capture_result = None
                    self._capture_event.set()
        except Exception as e:
            logger.debug(f"[pwcap] stdout reader ended: {e}")
        finally:
            current = self._proc is proc
            # Unblock any capture waiting on a helper that just died.
            if current:
                self._capture_result = None
                self._capture_event.set()
                self._sync_event.set()
            if current and time.monotonic() - self._started_at < 1.0:
                self._report_early_exit(proc)
            else:
                logger.info("[pwcap] helper exited")

    # A helper gone within a second never streamed; its stderr (usually an ld.so error) is the only clue.
    def _report_early_exit(self, proc: subprocess.Popen) -> None:
        if self._stderr_thread is not None:
            self._stderr_thread.join(timeout=0.5)
        try:
            code = proc.wait(timeout=1.0)
        except Exception:
            code = None
        tail = " | ".join(self._stderr_tail) or "no stderr output"
        logger.warning(f"[pwcap] helper exited right after start (code {code}): {tail}")

    def _read_stderr(self, proc: subprocess.Popen) -> None:
        try:
            for raw in iter(proc.stderr.readline, b""):
                line = raw.decode("utf-8", errors="replace").rstrip()
                if line:
                    logger.debug(f"[pwcap] helper: {line}")
                    self._stderr_tail.append(line)
        except Exception:
            pass

    def running(self) -> bool:
        proc = self._proc
        return proc is not None and proc.poll() is None

    def was_started(self) -> bool:
        return self._was_started

    def get_hash(self) -> Optional[Tuple[bytes, int]]:
        if not self.running():
            return None
        return self._sig

    def get_status(self) -> str:
        if not self.running():
            return "unavailable"
        return "ok" if self._sig is not None else "pending"

    def is_locked(self) -> bool:
        return self.running() and self._ready and self._locked

    def wait_first_frame(self, timeout: float = 0.5) -> None:
        """Give a helper that has just started time to deliver its first frame."""
        deadline = self._started_at + timeout
        while self.running() and self._sig is None and time.monotonic() < deadline:
            if self._ready and not self._locked:
                return
            time.sleep(0.01)

    def capture_frame(self, path: str, timeout: float = 2.5) -> Optional[Tuple[int, int, int]]:
        """Write the newest frame to path; returns (frame_seq, width, height) or None."""
        with self._lock:
            if not self.running() or not self._ready:
                return None
            self._capture_event.clear()
            self._capture_result = None
            self._same = {}
            self._new_text = False
            self._new_box = None
            try:
                self._proc.stdin.write(f"CAPTURE {path}\n".encode())
                self._proc.stdin.flush()
            except (OSError, ValueError) as e:
                logger.warning(f"[pwcap] capture send failed: {e}")
                return None
            if not self._capture_event.wait(timeout):
                logger.warning("[pwcap] capture timed out")
                return None
            return self._capture_result

    def sync_labels(self, labels: List[Tuple[int, int, int, int, int]], timeout: float = 1.0) -> Optional[Dict[int, int]]:
        """Make (id, left, top, right, bottom) the watched label set. Returns {id: ink percent} or None."""
        with self._lock:
            if not self.running() or not self._ready:
                return None
            self._sync_seq += 1
            self._sync_event.clear()
            self._sync_result = None
            self._label_looks = {}
            self._backdrop = None
            labels = labels[:MAX_LABELS]
            body = "".join(f" {i} {x0} {y0} {x1} {y1}" for i, x0, y0, x1, y1 in labels)
            try:
                self._proc.stdin.write(f"LABELS {self._sync_seq} {len(labels)}{body}\n".encode())
                self._proc.stdin.flush()
            except (OSError, ValueError) as e:
                logger.warning(f"[pwcap] label sync send failed: {e}")
                return None
            if not self._sync_event.wait(timeout):
                logger.warning("[pwcap] label sync timed out")
                return None
            return self._sync_result

    def get_ink(self) -> Dict[int, int]:
        return self._ink if self.running() else {}

    def get_same(self) -> Dict[int, int]:
        return self._same if self.running() else {}

    def new_text_seen(self) -> bool:
        """Text came to rest on screen that the last captured frame did not show."""
        return self._new_text and self.running()

    def new_text_box(self) -> Optional[List[int]]:
        """Where that text is, in frame pixels."""
        return self._new_box if self._new_text and self.running() else None

    def frame_size(self) -> Tuple[int, int]:
        return self._dims

    def get_looks(self) -> Dict[int, list]:
        """Colours the last label sync found under each label."""
        return self._label_looks if self.running() else {}

    def get_backdrop(self) -> Optional[list]:
        """[columns, rows, base64 of rgb cells]: the last synced frame in coarse cells, without the labels' letters."""
        return self._backdrop if self.running() else None

    def stop(self) -> None:
        with self._lock:
            proc = self._proc
            self._proc = None
            self._was_started = False
            self._sig = None
            self._ready = False
            self._locked = False
            self._ink = {}
            self._same = {}
            self._label_looks = {}
            self._backdrop = None
            self._new_text = False
            self._new_box = None
            if proc is None:
                return
            try:
                if proc.poll() is None:
                    try:
                        proc.stdin.write(b"QUIT\n")
                        proc.stdin.flush()
                    except (OSError, ValueError):
                        pass
                    try:
                        proc.wait(timeout=1.5)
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
                logger.warning(f"[pwcap] stop error: {e}")
            for f in (proc.stdin, proc.stdout, proc.stderr):
                try:
                    if f:
                        f.close()
                except Exception:
                    pass
            logger.debug("[pwcap] helper stopped")
