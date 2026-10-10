import csv
import io
import time
import sqlite3
import logging
import threading
from datetime import date, timedelta

from .translation_cache import normalize

logger = logging.getLogger(__name__)

# Leitner boxes: a correct answer moves the word up one box, a miss drops it back to box 1.
BOX_INTERVAL_DAYS = {1: 1, 2: 2, 3: 4, 4: 8, 5: 16}
LEARNED_BOX = 6
DAY = 86400

EXTRA_COLUMNS = [
    ("context", "TEXT"),
    ("app_id", "INTEGER"),
    ("app_name", "TEXT"),
    ("box", "INTEGER DEFAULT 0"),
    ("due_at", "INTEGER"),
    ("reviews", "INTEGER DEFAULT 0"),
    ("lapses", "INTEGER DEFAULT 0"),
]

SELECT_COLUMNS = """
    COALESCE(source_text, norm_text), translation, source_lang, target_lang, provider, note, created_at,
    context, app_id, app_name, box, due_at, reviews, lapses
"""


def _end_of_today():
    lt = time.localtime()
    return int(time.mktime((lt.tm_year, lt.tm_mon, lt.tm_mday, 23, 59, 59, 0, 0, -1)))


# Local midnight N days ahead, so "due tomorrow" holds at any hour and across DST changes.
def _due_in_days(days):
    lt = time.localtime()
    return int(time.mktime((lt.tm_year, lt.tm_mon, lt.tm_mday + days, 0, 0, 0, 0, 0, -1)))


def _row_to_entry(r):
    return {
        "source": r[0], "translation": r[1], "sourceLang": r[2], "targetLang": r[3],
        "provider": r[4] or "", "note": r[5] or "", "createdAt": r[6],
        "context": r[7] or "", "appId": r[8] or 0, "appName": r[9] or "",
        "box": r[10] or 0, "dueAt": r[11], "reviews": r[12] or 0, "lapses": r[13] or 0,
    }


class Dictionary:
    def __init__(self, db_path):
        self._db_path = db_path
        self._lock = threading.Lock()
        self._conn = sqlite3.connect(db_path, check_same_thread=False)
        self._conn.execute("PRAGMA journal_mode=WAL")
        self._conn.execute("PRAGMA synchronous=NORMAL")
        self._conn.execute(
            """
            CREATE TABLE IF NOT EXISTS entries (
                source_lang   TEXT NOT NULL,
                target_lang   TEXT NOT NULL,
                norm_text     TEXT NOT NULL,
                source_text   TEXT,
                translation   TEXT NOT NULL,
                provider      TEXT,
                note          TEXT,
                created_at    INTEGER,
                PRIMARY KEY (source_lang, target_lang, norm_text)
            )
            """
        )
        existing = {r[1] for r in self._conn.execute("PRAGMA table_info(entries)").fetchall()}
        for name, col_type in EXTRA_COLUMNS:
            if name not in existing:
                self._conn.execute(f"ALTER TABLE entries ADD COLUMN {name} {col_type}")
        self._conn.execute("CREATE TABLE IF NOT EXISTS review_days (day TEXT PRIMARY KEY)")
        self._conn.commit()

    def add(self, source_lang, target_lang, source_text, translation, provider="", note="",
            context="", app_id=0, app_name=""):
        if not source_text or not source_text.strip() or not translation:
            return
        now = int(time.time())
        with self._lock:
            # Re-saving keeps created_at, review progress, the (possibly hand-edited) translation and any field the new save leaves empty.
            self._conn.execute(
                """
                INSERT INTO entries
                    (source_lang, target_lang, norm_text, source_text, translation,
                     provider, note, created_at, context, app_id, app_name, box, due_at, reviews, lapses)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 0, 0)
                ON CONFLICT(source_lang, target_lang, norm_text) DO UPDATE SET
                    source_text = excluded.source_text,
                    provider = CASE WHEN excluded.provider = '' THEN entries.provider ELSE excluded.provider END,
                    note = CASE WHEN excluded.note = '' THEN entries.note ELSE excluded.note END,
                    context = CASE WHEN excluded.context = '' THEN entries.context ELSE excluded.context END,
                    app_id = CASE WHEN excluded.app_id = 0 THEN entries.app_id ELSE excluded.app_id END,
                    app_name = CASE WHEN excluded.app_name = '' THEN entries.app_name ELSE excluded.app_name END
                """,
                [source_lang, target_lang, normalize(source_text), source_text,
                 translation, provider or "", note or "", now, context or "",
                 int(app_id or 0), app_name or "", now],
            )
            self._conn.commit()

    def remove(self, source_lang, target_lang, source_text):
        with self._lock:
            cur = self._conn.execute(
                "DELETE FROM entries WHERE source_lang=? AND target_lang=? AND norm_text=?",
                [source_lang, target_lang, normalize(source_text)],
            )
            self._conn.commit()
        return cur.rowcount

    def update_entry(self, source_lang, target_lang, source_text, translation, note):
        with self._lock:
            cur = self._conn.execute(
                """
                UPDATE entries
                SET translation = CASE WHEN ? = '' THEN translation ELSE ? END, note = ?
                WHERE source_lang=? AND target_lang=? AND norm_text=?
                """,
                [translation or "", translation or "", note or "",
                 source_lang, target_lang, normalize(source_text)],
            )
            self._conn.commit()
        return cur.rowcount

    def record_review(self, source_lang, target_lang, source_text, knew):
        key = [source_lang, target_lang, normalize(source_text)]
        now = int(time.time())
        with self._lock:
            row = self._conn.execute(
                "SELECT box FROM entries WHERE source_lang=? AND target_lang=? AND norm_text=?", key
            ).fetchone()
            if row is None:
                return None
            box = row[0] or 0
            if knew:
                box = min(LEARNED_BOX, box + 1)
                due_at = None if box >= LEARNED_BOX else _due_in_days(BOX_INTERVAL_DAYS[box])
                lapse = 0
            else:
                box = 1
                due_at = _due_in_days(1)
                lapse = 1
            self._conn.execute(
                """
                UPDATE entries SET box=?, due_at=?, reviews=reviews+1, lapses=lapses+?
                WHERE source_lang=? AND target_lang=? AND norm_text=?
                """,
                [box, due_at, lapse] + key,
            )
            self._conn.execute(
                "INSERT OR IGNORE INTO review_days(day) VALUES (?)",
                [time.strftime("%Y-%m-%d", time.localtime(now))],
            )
            self._conn.commit()
        return {"box": box, "dueAt": due_at}

    def set_learned(self, source_lang, target_lang, source_text, learned):
        now = int(time.time())
        box = LEARNED_BOX if learned else 0
        due_at = None if learned else now
        with self._lock:
            cur = self._conn.execute(
                "UPDATE entries SET box=?, due_at=? WHERE source_lang=? AND target_lang=? AND norm_text=?",
                [box, due_at, source_lang, target_lang, normalize(source_text)],
            )
            self._conn.commit()
        return cur.rowcount

    def list_entries(self, limit=50000):
        with self._lock:
            rows = self._conn.execute(
                f"SELECT {SELECT_COLUMNS} FROM entries ORDER BY created_at DESC LIMIT ?",
                [limit],
            ).fetchall()
        return [_row_to_entry(r) for r in rows]

    def stats(self):
        with self._lock:
            total, learned, due, games = self._conn.execute(
                """
                SELECT COUNT(*),
                       SUM(CASE WHEN box >= ? THEN 1 ELSE 0 END),
                       SUM(CASE WHEN box < ? AND COALESCE(due_at, 0) <= ? THEN 1 ELSE 0 END),
                       COUNT(DISTINCT CASE WHEN app_id > 0 THEN app_id END)
                FROM entries
                """,
                [LEARNED_BOX, LEARNED_BOX, _end_of_today()],
            ).fetchone()
            days = {r[0] for r in self._conn.execute("SELECT day FROM review_days").fetchall()}
        d = date.today()
        if d.isoformat() not in days:
            d -= timedelta(days=1)
        streak = 0
        while d.isoformat() in days:
            streak += 1
            d -= timedelta(days=1)
        return {"total": total or 0, "learned": learned or 0, "due": due or 0,
                "games": games or 0, "streak": streak}

    def export_text(self, fmt, app_id=0):
        with self._lock:
            if app_id:
                rows = self._conn.execute(
                    f"SELECT {SELECT_COLUMNS} FROM entries WHERE app_id=? ORDER BY created_at DESC", [int(app_id)]
                ).fetchall()
            else:
                rows = self._conn.execute(
                    f"SELECT {SELECT_COLUMNS} FROM entries ORDER BY created_at DESC"
                ).fetchall()
        entries = [_row_to_entry(r) for r in rows]
        out = io.StringIO()
        if fmt == "anki":
            def flat(s):
                s = " ".join((s or "").split())
                # Anki skips lines that start with '#', so a leading space keeps such words importable.
                return " " + s if s.startswith("#") else s
            # Header lines let Anki pick the separator and the tags column without any import dialog setup.
            out.write("#separator:tab\n#html:false\n#tags column:4\n")
            for e in entries:
                tags = [f"{e['sourceLang']}-{e['targetLang']}"]
                game_tag = "".join(c if c.isalnum() else "_" for c in e["appName"]).strip("_")
                if game_tag:
                    tags.append(game_tag)
                out.write("\t".join([flat(e["source"]), flat(e["translation"]), flat(e["context"]), " ".join(tags)]) + "\n")
        else:
            w = csv.writer(out)
            w.writerow(["source_lang", "target_lang", "source", "translation", "note", "context",
                        "game", "box", "reviews", "lapses", "created_at", "due_at"])
            for e in entries:
                w.writerow([e["sourceLang"], e["targetLang"], e["source"], e["translation"], e["note"],
                            e["context"], e["appName"], e["box"], e["reviews"], e["lapses"],
                            e["createdAt"], e["dueAt"] or ""])
        return out.getvalue(), len(entries)

    def contains_many(self, source_lang, target_lang, source_texts):
        with self._lock:
            return [
                self._conn.execute(
                    "SELECT 1 FROM entries WHERE source_lang=? AND target_lang=? AND norm_text=? LIMIT 1",
                    [source_lang, target_lang, normalize(t)],
                ).fetchone() is not None
                for t in source_texts
            ]

    def saved_keys(self):
        with self._lock:
            rows = self._conn.execute(
                "SELECT source_lang, target_lang, COALESCE(source_text, norm_text) FROM entries"
            ).fetchall()
        return [{"sourceLang": r[0], "targetLang": r[1], "source": r[2]} for r in rows]

    def clear(self):
        with self._lock:
            count = self._conn.execute("SELECT COUNT(*) FROM entries").fetchone()[0]
            self._conn.execute("DELETE FROM entries")
            self._conn.execute("DELETE FROM review_days")
            self._conn.commit()
            self._conn.execute("VACUUM")
        return count

    def close(self):
        with self._lock:
            self._conn.close()
