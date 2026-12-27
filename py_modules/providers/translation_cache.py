import os
import re
import json
import time
import sqlite3
import logging
import threading

logger = logging.getLogger(__name__)

# A request reuses a cached entry only if its tier is >= the selected provider's tier, so quality only flows downward
PROVIDER_TIERS = {
    "ct2": 1,
    "ct2_sugoi": 1.5,
    "freegoogle": 2,
    "googlecloud": 3,
    "gemini_vision": 3,
}

# When exceeded, the least recently used rows are dropped
MAX_ROWS = 50000
MAX_VERSION_ROWS = 5000

_WHITESPACE = re.compile(r"\s+")
# Some games put a space before punctuation; the key ignores it so the same line hits either way
_SPACE_BEFORE_PUNCT = re.compile(r" ([,.!?;:])")

# Bumped when cache_key changes shape or saved translations went bad, so an existing database is put right once
KEY_VERSION = 2


def _fold(text):
    return _SPACE_BEFORE_PUNCT.sub(r"\1", _WHITESPACE.sub(" ", text.strip()))


# Dictionary lookups ignore case, a word capitalized at a sentence start is still the same entry
def normalize(text):
    return _fold(text).casefold()


# The cache keeps the case, an all-caps label and the same word in lower case may translate differently
def cache_key(text):
    return _fold(text)


class TranslationCache:
    def __init__(self, db_path):
        self._db_path = db_path
        self._lock = threading.Lock()
        self._conn = sqlite3.connect(db_path, check_same_thread=False)
        self._conn.execute("PRAGMA journal_mode=WAL")
        self._conn.execute("PRAGMA synchronous=NORMAL")
        self._conn.execute(
            """
            CREATE TABLE IF NOT EXISTS translations (
                source_lang   TEXT NOT NULL,
                target_lang   TEXT NOT NULL,
                norm_text     TEXT NOT NULL,
                source_text   TEXT,
                translation   TEXT NOT NULL,
                tier          INTEGER NOT NULL,
                provider      TEXT,
                created_at    INTEGER,
                last_used_at  INTEGER,
                hit_count     INTEGER DEFAULT 0,
                PRIMARY KEY (source_lang, target_lang, norm_text)
            )
            """
        )
        self._conn.execute(
            """
            CREATE TABLE IF NOT EXISTS versions (
                source_lang   TEXT NOT NULL,
                target_lang   TEXT NOT NULL,
                norm_text     TEXT NOT NULL,
                versions      TEXT NOT NULL,
                PRIMARY KEY (source_lang, target_lang, norm_text)
            )
            """
        )
        cols = [r[1] for r in self._conn.execute("PRAGMA table_info(translations)")]
        if "source_text" not in cols:
            self._conn.execute("ALTER TABLE translations ADD COLUMN source_text TEXT")
        self._conn.commit()
        self._rebuild_keys()

    def _rebuild_keys(self):
        if self._conn.execute("PRAGMA user_version").fetchone()[0] >= KEY_VERSION:
            return
        # Free Google used to translate wrapped sentences row by row
        self._conn.execute("DELETE FROM translations WHERE provider='freegoogle' AND instr(source_text, char(10)) > 0")
        rows = self._conn.execute("SELECT rowid, source_text, norm_text FROM translations").fetchall()
        changed = dropped = 0
        for rowid, source_text, old_key in rows:
            key = cache_key(source_text) if source_text else old_key
            if key == old_key:
                continue
            try:
                self._conn.execute("UPDATE translations SET norm_text=? WHERE rowid=?", [key, rowid])
                changed += 1
            except sqlite3.IntegrityError:
                # Two old rows fold onto one new key; the one already holding it stays
                self._conn.execute("DELETE FROM translations WHERE rowid=?", [rowid])
                dropped += 1
        self._conn.execute(f"PRAGMA user_version={int(KEY_VERSION)}")
        self._conn.commit()
        logger.info(f"Translation cache keys rebuilt: {changed} updated, {dropped} duplicates dropped, {len(rows)} rows")

    def get_many(self, texts, source_lang, target_lang, min_tier):
        norm_by_input = {}
        for text in texts:
            if text and text.strip():
                norm_by_input[text] = cache_key(text)
        if not norm_by_input:
            return {}

        unique_norms = list(set(norm_by_input.values()))
        placeholders = ",".join("?" for _ in unique_norms)
        with self._lock:
            rows = self._conn.execute(
                f"""
                SELECT norm_text, translation FROM translations
                WHERE source_lang=? AND target_lang=? AND tier>=?
                  AND norm_text IN ({placeholders})
                """,
                [source_lang, target_lang, min_tier, *unique_norms],
            ).fetchall()

            if rows:
                hit_norms = [r[0] for r in rows]
                hit_placeholders = ",".join("?" for _ in hit_norms)
                self._conn.execute(
                    f"""
                    UPDATE translations
                    SET hit_count = hit_count + 1, last_used_at = ?
                    WHERE source_lang=? AND target_lang=?
                      AND norm_text IN ({hit_placeholders})
                    """,
                    [int(time.time()), source_lang, target_lang, *hit_norms],
                )
                self._conn.commit()

        translation_by_norm = {r[0]: r[1] for r in rows}
        return {
            text: translation_by_norm[norm]
            for text, norm in norm_by_input.items()
            if norm in translation_by_norm
        }

    def put_many(self, pairs, source_lang, target_lang, tier, provider, replace=False):
        now = int(time.time())
        rows = []
        for text, translation in pairs:
            if not text or not text.strip() or not translation:
                continue
            rows.append((source_lang, target_lang, cache_key(text), text,
                         translation, tier, provider, now, now))
        if not rows:
            return

        # Only a higher tier may overwrite, except a user retry, which replaces whatever they rejected
        tier_guard = "" if replace else "WHERE excluded.tier > translations.tier"
        with self._lock:
            self._conn.executemany(
                f"""
                INSERT INTO translations
                    (source_lang, target_lang, norm_text, source_text, translation,
                     tier, provider, created_at, last_used_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(source_lang, target_lang, norm_text) DO UPDATE SET
                    source_text = excluded.source_text,
                    translation = excluded.translation,
                    tier = excluded.tier,
                    provider = excluded.provider,
                    last_used_at = excluded.last_used_at
                {tier_guard}
                """,
                rows,
            )
            self._conn.commit()
            self._evict_if_needed()

    def get_versions(self, texts, source_lang, target_lang):
        with self._lock:
            rows = {t: self._conn.execute(
                "SELECT versions FROM versions WHERE source_lang=? AND target_lang=? AND norm_text=?",
                [source_lang, target_lang, cache_key(t)],
            ).fetchone() for t in texts}
        return {t: json.loads(r[0]) for t, r in rows.items() if r}

    def put_versions(self, versions_by_text, source_lang, target_lang):
        rows = [(source_lang, target_lang, cache_key(t), json.dumps(v, ensure_ascii=False)) for t, v in versions_by_text.items()]
        if not rows:
            return
        with self._lock:
            self._conn.executemany("INSERT OR REPLACE INTO versions VALUES (?, ?, ?, ?)", rows)
            self._conn.execute(
                "DELETE FROM versions WHERE rowid NOT IN (SELECT rowid FROM versions ORDER BY rowid DESC LIMIT ?)", [MAX_VERSION_ROWS])
            self._conn.commit()

    def _evict_if_needed(self):
        count = self._conn.execute("SELECT COUNT(*) FROM translations").fetchone()[0]
        if count <= MAX_ROWS:
            return
        to_remove = count - MAX_ROWS
        self._conn.execute(
            """
            DELETE FROM translations WHERE rowid IN (
                SELECT rowid FROM translations ORDER BY last_used_at ASC LIMIT ?
            )
            """,
            [to_remove],
        )
        self._conn.commit()
        logger.info(f"Translation cache evicted {to_remove} least-used entries (cap {MAX_ROWS})")

    def clear(self):
        with self._lock:
            count = self._conn.execute("SELECT COUNT(*) FROM translations").fetchone()[0]
            self._conn.execute("DELETE FROM translations")
            self._conn.execute("DELETE FROM versions")
            self._conn.commit()
            self._conn.execute("VACUUM")
        return count

    def stats(self):
        with self._lock:
            row = self._conn.execute(
                "SELECT COUNT(*), COALESCE(SUM(hit_count), 0) FROM translations"
            ).fetchone()
        size_bytes = os.path.getsize(self._db_path) if os.path.exists(self._db_path) else 0
        return {"entries": row[0], "hits": row[1], "size_bytes": size_bytes}

    def list_entries(self, limit=300):
        with self._lock:
            rows = self._conn.execute(
                """
                SELECT COALESCE(source_text, norm_text), translation,
                       source_lang, target_lang, tier, hit_count, created_at, provider
                FROM translations
                ORDER BY created_at DESC
                LIMIT ?
                """,
                [limit],
            ).fetchall()
        return [
            {"source": r[0], "translation": r[1], "sourceLang": r[2],
             "targetLang": r[3], "tier": r[4], "hits": r[5], "createdAt": r[6], "provider": r[7]}
            for r in rows
        ]

    def delete_entry(self, source_lang, target_lang, source_text):
        with self._lock:
            key = [source_lang, target_lang, cache_key(source_text)]
            cur = self._conn.execute("DELETE FROM translations WHERE source_lang=? AND target_lang=? AND norm_text=?", key)
            self._conn.execute("DELETE FROM versions WHERE source_lang=? AND target_lang=? AND norm_text=?", key)
            self._conn.commit()
        return cur.rowcount

    def delete_many(self, source_lang, target_lang, source_texts):
        norms = list({cache_key(t) for t in source_texts if t and t.strip()})
        if not norms:
            return 0
        placeholders = ",".join("?" for _ in norms)
        with self._lock:
            cur = self._conn.execute(
                f"DELETE FROM translations WHERE source_lang=? AND target_lang=? AND norm_text IN ({placeholders})",
                [source_lang, target_lang, *norms],
            )
            self._conn.execute(
                f"DELETE FROM versions WHERE source_lang=? AND target_lang=? AND norm_text IN ({placeholders})",
                [source_lang, target_lang, *norms],
            )
            self._conn.commit()
        return cur.rowcount

    def close(self):
        with self._lock:
            self._conn.close()