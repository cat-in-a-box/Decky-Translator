import time
import sqlite3
import logging
import threading

from .translation_cache import normalize

logger = logging.getLogger(__name__)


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
        self._conn.commit()

    def add(self, source_lang, target_lang, source_text, translation, provider="", note=""):
        if not source_text or not source_text.strip() or not translation:
            return
        now = int(time.time())
        with self._lock:
            # don't reset created_at on re-save
            self._conn.execute(
                """
                INSERT INTO entries
                    (source_lang, target_lang, norm_text, source_text, translation,
                     provider, note, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(source_lang, target_lang, norm_text) DO UPDATE SET
                    source_text = excluded.source_text,
                    translation = excluded.translation,
                    provider = excluded.provider,
                    note = excluded.note
                """,
                [source_lang, target_lang, normalize(source_text), source_text,
                 translation, provider, note, now],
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

    def set_note(self, source_lang, target_lang, source_text, note):
        with self._lock:
            cur = self._conn.execute(
                "UPDATE entries SET note=? WHERE source_lang=? AND target_lang=? AND norm_text=?",
                [note, source_lang, target_lang, normalize(source_text)],
            )
            self._conn.commit()
        return cur.rowcount

    def list_entries(self, limit=50000):
        with self._lock:
            rows = self._conn.execute(
                """
                SELECT COALESCE(source_text, norm_text), translation,
                       source_lang, target_lang, provider, note, created_at
                FROM entries
                ORDER BY created_at DESC
                LIMIT ?
                """,
                [limit],
            ).fetchall()
        return [
            {"source": r[0], "translation": r[1], "sourceLang": r[2],
             "targetLang": r[3], "provider": r[4], "note": r[5] or "", "createdAt": r[6]}
            for r in rows
        ]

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
            self._conn.commit()
            self._conn.execute("VACUUM")
        return count

    def close(self):
        with self._lock:
            self._conn.close()
