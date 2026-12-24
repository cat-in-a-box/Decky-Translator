#!/usr/bin/env python3
"""
Subprocess OCR runner for Chrome Screen AI. Loads libchromescreenai.so via
ctypes, with the same JSON-line protocol used by rapidocr_subprocess.py.

  Oneshot: python chromescreenai_subprocess.py <image> <model_dir> <min_conf> [<language>]
  Worker:  python chromescreenai_subprocess.py --worker
"""

import ctypes
import json
import math
import os
import sys
import time


_WORKER_MODE = '--worker' in sys.argv

# An upright label cannot stand in for text that lies on its side or upside down.
_MAX_TILT_DEG = 45

# A game of one of these shapes stands between two black bars on a wider screen.
_GAME_SHAPES = (5 / 4, 4 / 3, 16 / 10, 16 / 9)


# Skia structs PerformOCR reads. Only populated fields matter.
class _SkColorInfo(ctypes.Structure):
    _fields_ = [
        ('fColorSpace', ctypes.c_void_p),
        ('fColorType', ctypes.c_int32),
        ('fAlphaType', ctypes.c_int32),
    ]


class _SkISize(ctypes.Structure):
    _fields_ = [
        ('fWidth', ctypes.c_int32),
        ('fHeight', ctypes.c_int32),
    ]


class _SkImageInfo(ctypes.Structure):
    _fields_ = [
        ('fColorInfo', _SkColorInfo),
        ('fDimensions', _SkISize),
    ]


class _SkPixmap(ctypes.Structure):
    _fields_ = [
        ('fPixels', ctypes.c_void_p),
        ('fRowBytes', ctypes.c_size_t),
        ('fInfo', _SkImageInfo),
    ]


class _SkBitmap(ctypes.Structure):
    _fields_ = [
        ('fPixelRef', ctypes.c_void_p),
        ('fPixmap', _SkPixmap),
        ('fFlags', ctypes.c_uint32),
    ]


# Callback signatures for SetFileContentFunctions.
_SizeCb = ctypes.CFUNCTYPE(ctypes.c_uint32, ctypes.c_char_p)
_ContentCb = ctypes.CFUNCTYPE(None, ctypes.c_char_p, ctypes.c_uint32, ctypes.c_void_p)


class ScreenAIEngine:
    """Wraps libchromescreenai.so and PerformOCR."""

    def __init__(self, model_dir):
        self.model_dir = model_dir

        # Anchor CFUNCTYPE refs on self; GC would dangle the C callbacks.
        @_SizeCb
        def get_size(p):
            try:
                full = os.path.join(self.model_dir, p.decode('utf-8'))
                return os.path.getsize(full) if os.path.exists(full) else 0
            except Exception:
                return 0

        @_ContentCb
        def get_content(p, n, out_ptr):
            try:
                full = os.path.join(self.model_dir, p.decode('utf-8'))
                if not os.path.exists(full):
                    return
                with open(full, 'rb') as f:
                    data = f.read(n)
                ctypes.memmove(out_ptr, data, len(data))
            except Exception:
                pass

        self._size_cb = get_size
        self._content_cb = get_content

        so_path = os.path.join(self.model_dir, 'libchromescreenai.so')
        if not os.path.exists(so_path):
            raise FileNotFoundError(f"libchromescreenai.so not found at {so_path}")

        dll_mode = getattr(os, 'RTLD_LAZY', 1)
        self.lib = ctypes.CDLL(so_path, mode=dll_mode)

        self.lib.SetFileContentFunctions.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
        self.lib.SetFileContentFunctions.restype = None
        self.lib.InitOCRUsingCallback.restype = ctypes.c_bool
        self.lib.SetOCRLightMode.argtypes = [ctypes.c_bool]
        self.lib.SetOCRLightMode.restype = None
        self.lib.PerformOCR.argtypes = [
            ctypes.POINTER(_SkBitmap), ctypes.POINTER(ctypes.c_uint32)
        ]
        self.lib.PerformOCR.restype = ctypes.c_void_p
        self.lib.FreeLibraryAllocatedCharArray.argtypes = [ctypes.c_void_p]
        self.lib.FreeLibraryAllocatedCharArray.restype = None
        self.lib.GetMaxImageDimension.restype = ctypes.c_uint32

        self.lib.SetFileContentFunctions(
            ctypes.cast(self._size_cb, ctypes.c_void_p),
            ctypes.cast(self._content_cb, ctypes.c_void_p),
        )

        if not self.lib.InitOCRUsingCallback():
            raise RuntimeError("InitOCRUsingCallback returned False")

        # Light mode is the smaller/faster model; we want full quality.
        self.lib.SetOCRLightMode(False)

        self.max_dim = int(self.lib.GetMaxImageDimension()) or 2048

    def perform(self, rgba_bytes, width, height):
        # The model looks at a picture of a fixed width, so with the bars in it small text gets lost.
        bar = _side_bar(rgba_bytes, width, height)
        if bar:
            import numpy as np
            rgba_bytes = np.frombuffer(rgba_bytes, np.uint8, width * height * 4).reshape(height, width, 4)[:, bar:width - bar].tobytes()
            width -= 2 * bar
        bitmap = _SkBitmap()
        # Anchor the buffer on self so it isn't GCed during PerformOCR.
        self._buffer_bytes = rgba_bytes
        self._buffer = ctypes.c_char_p(rgba_bytes)
        bitmap.fPixmap.fPixels = ctypes.cast(self._buffer, ctypes.c_void_p)
        bitmap.fPixmap.fRowBytes = width * 4
        bitmap.fPixmap.fInfo.fColorInfo.fColorType = 4   # kRGBA_8888
        bitmap.fPixmap.fInfo.fColorInfo.fAlphaType = 1   # kOpaque
        bitmap.fPixmap.fInfo.fDimensions.fWidth = width
        bitmap.fPixmap.fInfo.fDimensions.fHeight = height

        out_len = ctypes.c_uint32(0)
        ptr = self.lib.PerformOCR(ctypes.byref(bitmap), ctypes.byref(out_len))
        if not ptr:
            return None
        try:
            data = ctypes.string_at(ptr, out_len.value)
        finally:
            self.lib.FreeLibraryAllocatedCharArray(ptr)
        return _moved_right(data, bar) if bar else data


def _side_bar(rgba, width, height):
    """Width of the black bar on either side of the game, 0 without one."""
    import numpy as np
    pixels = np.frombuffer(rgba, np.uint8, width * height * 4).reshape(height, width, 4)[..., :3]
    black = lambda part: part[::16].max() <= 8 and part.max() <= 8
    for shape in _GAME_SHAPES:
        bar = int((width - height * shape) / 2)
        if bar < .015 * width:
            break
        if black(pixels[:, :bar]) and black(pixels[:, width - bar:]):
            return bar
    return 0


def _moved_right(proto_bytes, by):
    from providers.chromescreenai_protos.chrome_screen_ai_pb2 import VisualAnnotation
    ann = VisualAnnotation()
    ann.ParseFromString(proto_bytes)
    for line in ann.lines:
        for part in (line, *line.words, *(s for word in line.words for s in word.symbols)):
            part.bounding_box.x += by
    return ann.SerializeToString()


def _load_image_rgba(image_path, max_dim):
    """Returns (rgba, w, h, scale_x, scale_y); scale maps back to original."""
    img = None
    # DTRW = raw RGBA from the pipewire helper, skips PNG decode and PIL entirely.
    with open(image_path, 'rb') as f:
        head = f.read(12)
        if head[:4] == b'DTRW':
            w = int.from_bytes(head[4:8], 'little')
            h = int.from_bytes(head[8:12], 'little')
            data = f.read()
            if w <= 0 or h <= 0 or len(data) < w * h * 4:
                raise ValueError(f"corrupt DTRW frame {w}x{h} ({len(data)} bytes)")
            if max(w, h) <= max_dim:
                return data[:w * h * 4], w, h, 1.0, 1.0
            # Docked displays can exceed the model's max dimension, downscale like the PNG path.
            from PIL import Image
            img = Image.frombuffer('RGBA', (w, h), data[:w * h * 4], 'raw', 'RGBA', 0, 1)

    from PIL import Image

    if img is None:
        img = Image.open(image_path)
    orig_w, orig_h = img.size

    if max(orig_w, orig_h) > max_dim:
        factor = min(max_dim / orig_w, max_dim / orig_h)
        new_w = max(1, int(orig_w * factor))
        new_h = max(1, int(orig_h * factor))
        img = img.resize((new_w, new_h), Image.Resampling.LANCZOS)

    if img.mode != 'RGBA':
        img = img.convert('RGBA')

    w, h = img.size
    scale_x = orig_w / w if w else 1.0
    scale_y = orig_h / h if h else 1.0
    return img.tobytes(), w, h, scale_x, scale_y


def _caption_reader():
    try:
        from providers.caption_pieces import CaptionReader
        return CaptionReader()
    except Exception as e:
        print(f"Keys and icons stay inside the labels: {e}", file=sys.stderr)
        return None


def _is_dialog(text):
    return len(text) > 15 or any(p in text for p in '.?!,:;"')


# Per line None to keep it whole, or the captions in it with what the game draws beside them.
def _captions_of(lines, reader, frame, language):
    if reader is None or frame is None:
        return [None] * len(lines)
    try:
        return reader.read(*frame, [{
            "text": line.utf8_string,
            "box": (line.bounding_box.x, line.bounding_box.y, line.bounding_box.width, line.bounding_box.height),
            "angle": (line.bounding_box.angle + 180.0) % 360.0 - 180.0,
            "words": [{
                "text": word.utf8_string.strip(),
                "box": (word.bounding_box.x, word.bounding_box.y, word.bounding_box.width, word.bounding_box.height),
                "spaced": word.has_space_after,
                "letters": [(s.bounding_box.x, s.bounding_box.y, s.bounding_box.width, s.bounding_box.height) for s in word.symbols],
            } for word in line.words if word.utf8_string.strip()],
        } for line in lines], language, time.monotonic() * 1000)
    except Exception as e:
        print(f"Reading keys and icons failed: {e!r}", file=sys.stderr)
        return [None] * len(lines)


def _guessed_letters(text, box):
    """Where letters usually stand inside the box of their row, for a row whose pixels did not show them."""
    left, top, right, bottom = box
    height = bottom - top
    if any(c > "\u22ff" or "\u0590" <= c <= "\u1dff" for c in text):
        foot = .96
    else:
        foot = .79 if any(c in "gjpqyруфцщ" for c in text) else .9
    return [left, top + .04 * height, right, top + foot * height, 0]


def _caption_region(region, caption, scale_x, scale_y):
    region = dict(region)
    if caption["inks"]:
        region["inks"] = caption["inks"]
    if caption["box"] is None:
        return region
    x0, y0, x1, y1 = caption["box"]
    if caption["cut"]:
        region["text"] = caption["text"]
        region["is_dialog"] = _is_dialog(caption["text"])
        region["rect"] = {"left": int(round(x0 * scale_x)), "top": int(round(y0 * scale_y)),
                          "right": int(round(x1 * scale_x)), "bottom": int(round(y1 * scale_y))}
    rect = region["rect"]
    letters = None
    if caption["cut"] or not region.get("angle"):
        letters = caption.get("letters") or _guessed_letters(region["text"], caption["box"])
    if letters:
        x0_, y0_, x1_, y1_, *weight = letters
        region["letters"] = [round(v, 2) for v in (x0_ * scale_x - rect["left"], y0_ * scale_y - rect["top"],
                                                   x1_ * scale_x - rect["left"], y1_ * scale_y - rect["top"])] + weight
    # The free room is counted from the label's own box, which can be a little off the box of its words.
    for side, off in (("before", rect["left"] - x0 * scale_x), ("after", x1 * scale_x - rect["right"])):
        thing = caption.get(side)
        if not thing:
            continue
        region[side] = {"gap": round(max(0.0, thing["gap"] * scale_x + off), 1)}
        if thing.get("icon"):
            region[side]["icon"] = True
        if "past" in thing:
            region[side]["past"] = None if thing["past"] is None else round(max(0.0, thing["past"] * scale_x + off), 1)
        if thing.get("text"):
            region[side].update(text=thing["text"], left=int(round(thing["left"] * scale_x)), right=int(round(thing["right"] * scale_x)))
            region[side].update({k: True for k in ("count", "apart") if thing.get(k)})
    return region


def _tilt_of(text, box, angle, frame):
    """Slope to draw the label at, None for a level one."""
    # A smaller tilt keeps both ends of the text inside an upright label.
    if box[2] * math.sin(math.radians(abs(angle))) >= box[3] / 2:
        return angle
    if frame is None:
        return None
    import numpy as np
    from providers.line_tilt import seen_tilt
    rgba, width, height = frame
    return seen_tilt(text, box, angle, np.frombuffer(rgba, np.uint8, width * height * 4).reshape(height, width, 4))


def _turned_letters(text, centre, width, height, tilt, frame, scale_x, scale_y):
    """Letters of a tilted row from the corner of its upright rect. They tell how heavy the text is."""
    if frame is None:
        return None
    from providers.caption_pixels import Frame, turned_letters
    letters = turned_letters(Frame(*frame), centre, width, height, tilt, text)
    return letters and [round(v * scale, 2) for v, scale in zip(letters, (scale_x, scale_y, scale_x, scale_y))] + letters[4:]


def _proto_to_regions(proto_bytes, scale_x, scale_y, min_confidence, reader=None, frame=None, language=""):
    from providers.chromescreenai_protos.chrome_screen_ai_pb2 import VisualAnnotation

    ann = VisualAnnotation()
    ann.ParseFromString(proto_bytes)

    lines = []
    whole = []
    for line in ann.lines:
        text = (line.utf8_string or "").strip()
        if not text:
            continue
        # Per-line confidence is in [0,1]; drop low-confidence noise.
        confidence = float(line.confidence) if line.confidence else 0.0
        if confidence and confidence < min_confidence:
            continue

        bb = line.bounding_box
        angle = (bb.angle + 180.0) % 360.0 - 180.0
        if abs(angle) > _MAX_TILT_DEG:
            continue

        # The box is turned clockwise around its top-left corner, so an upright one of the same size goes around its centre.
        w, h = bb.width, bb.height
        turn = math.radians(angle)
        cx = bb.x + (w * math.cos(turn) - h * math.sin(turn)) / 2
        cy = bb.y + (w * math.sin(turn) + h * math.cos(turn)) / 2
        left = int(round((cx - w / 2) * scale_x))
        top = int(round((cy - h / 2) * scale_y))
        right = int(round((cx + w / 2) * scale_x))
        bottom = int(round((cy + h / 2) * scale_y))

        region = {
            "text": text,
            "rect": {"left": left, "top": top, "right": right, "bottom": bottom},
            "confidence": confidence,
            "is_dialog": _is_dialog(text),
            "block": line.block_id,
        }
        tilt = _tilt_of(text, (bb.x, bb.y, w, h), angle, frame)
        if tilt is not None:
            region["angle"] = round(tilt, 1)
            letters = _turned_letters(text, (cx, cy), w, h, tilt, frame, scale_x, scale_y)
            if letters:
                region["letters"] = letters
        lines.append(line)
        whole.append(region)

    regions = []
    for region, captions in zip(whole, _captions_of(lines, reader, frame, language)):
        regions += [region] if captions is None else [_caption_region(region, c, scale_x, scale_y) for c in captions]
    return regions


def run_oneshot(image_path, model_dir, min_confidence, language=""):
    debug = []
    try:
        debug.append(f"Python: {sys.version}")
        engine = ScreenAIEngine(model_dir)
        debug.append(f"max_dim: {engine.max_dim}")

        rgba, w, h, sx, sy = _load_image_rgba(image_path, engine.max_dim)
        debug.append(f"image: {w}x{h} (scale {sx:.3f},{sy:.3f})")

        proto = engine.perform(rgba, w, h)
        if proto is None:
            return {"error": "PerformOCR returned null", "regions": [], "debug": debug}

        regions = _proto_to_regions(proto, sx, sy, min_confidence, _caption_reader(), (rgba, w, h), language)
        return {"error": None, "regions": regions, "debug": debug}

    except Exception as e:
        import traceback
        debug.append(traceback.format_exc())
        return {"error": str(e), "regions": [], "debug": debug}


def _write_line(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


def worker_main():
    """Long-lived worker. Mirrors rapidocr_subprocess.worker_main protocol.

      >>> {"type":"init","model_dir":"...","min_confidence":0.5}
      <<< {"type":"ready","error":null}

      >>> {"type":"recognize","image_path":"/tmp/x.png","language":"ja"}
      <<< {"type":"result","error":null,"regions":[...]}

      >>> {"type":"shutdown"}
    """
    engine = None
    reader = None
    cfg = {"model_dir": "", "min_confidence": 0.5, "light": False}

    try:
        while True:
            line = sys.stdin.readline()
            if not line:
                break
            line = line.strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except json.JSONDecodeError as e:
                _write_line({"type": "result", "error": f"bad json: {e}", "regions": []})
                continue

            mtype = msg.get("type")

            if mtype == "init":
                try:
                    for k in cfg.keys():
                        if k in msg:
                            cfg[k] = msg[k]
                    engine = ScreenAIEngine(cfg["model_dir"])
                    if cfg["light"]:
                        engine.lib.SetOCRLightMode(True)
                    reader = _caption_reader()
                    _write_line({"type": "ready", "error": None})
                except Exception as e:
                    import traceback
                    _write_line({
                        "type": "ready",
                        "error": f"{e}\n{traceback.format_exc()}",
                    })

            elif mtype == "recognize":
                try:
                    if engine is None:
                        _write_line({"type": "result", "error": "not initialized", "regions": []})
                        continue
                    image_path = msg.get("image_path", "")
                    if not image_path or not os.path.exists(image_path):
                        _write_line({"type": "result", "error": "image not found", "regions": []})
                        continue

                    rgba, w, h, sx, sy = _load_image_rgba(image_path, engine.max_dim)
                    proto = engine.perform(rgba, w, h)
                    if proto is None:
                        _write_line({"type": "result", "error": "PerformOCR null", "regions": []})
                        continue
                    regions = _proto_to_regions(proto, sx, sy, cfg["min_confidence"], reader, (rgba, w, h), msg.get("language") or "")
                    _write_line({"type": "result", "error": None, "regions": regions})
                except Exception as e:
                    import traceback
                    _write_line({
                        "type": "result",
                        "error": str(e),
                        "regions": [],
                        "trace": traceback.format_exc(),
                    })

            elif mtype == "set_light":
                try:
                    if engine is None:
                        _write_line({"type": "light_set", "error": "not initialized"})
                        continue
                    cfg["light"] = bool(msg.get("light"))
                    engine.lib.SetOCRLightMode(cfg["light"])
                    _write_line({"type": "light_set", "error": None})
                except Exception as e:
                    _write_line({"type": "light_set", "error": str(e)})

            elif mtype == "shutdown":
                break

            else:
                _write_line({"type": "result", "error": f"unknown type: {mtype}", "regions": []})

    except KeyboardInterrupt:
        pass


def main():
    if _WORKER_MODE:
        worker_main()
        return

    if len(sys.argv) < 4:
        print(json.dumps({
            "error": "Usage: chromescreenai_subprocess.py <image> <model_dir> <min_confidence> [<language>]",
            "regions": [],
        }))
        sys.exit(1)

    image_path = sys.argv[1]
    model_dir = sys.argv[2]
    min_confidence = float(sys.argv[3])
    language = sys.argv[4] if len(sys.argv) > 4 else ""
    print(json.dumps(run_oneshot(image_path, model_dir, min_confidence, language)))


if __name__ == '__main__':
    main()
