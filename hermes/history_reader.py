#!/usr/bin/env python3
"""Read-only access to Hermes' own session store (M2, issue 04).

This replaces watch.js's log tailing. Instead of parsing a text log written by
someone else's process, the exporter reads the same SQLite database the gateway
writes — so there is no intermediate format to drift and no reliance on log
lines that may or may not be emitted.

Everything here is strictly read-only: the connection is opened through a
`mode=ro` URI *and* `PRAGMA query_only`, so a bug in a caller cannot write to the
live store even by accident. A test asserts that a write attempt fails.

Schema citations are against `reports/state-schema.txt`, dumped from the running
instance on 2026-10-02 (`code_sha a3b56cac95…`). If the gateway is upgraded, that
dump should be regenerated and the column list here re-checked.
"""

from __future__ import annotations

import hashlib
import sqlite3
from pathlib import Path

# The columns this reader exposes, selected explicitly rather than with `*` so an
# added upstream column cannot silently change our row shape. The set is the full
# message row minus the large ones the exporter has no use for (`tool_calls`,
# `api_content`); not every column here is read yet.
MESSAGE_COLUMNS = (
    "id", "session_id", "role", "content", "tool_name", "timestamp",
    "finish_reason", "platform_message_id", "display_kind", "display_metadata",
    "active", "compacted", "observed", "message_uid",
)

SESSION_COLUMNS = (
    "id", "source", "user_id", "session_key", "chat_id", "chat_type",
    "profile_name", "transport_profile", "started_at", "ended_at", "message_count",
)


def open_readonly(db_path: Path | str) -> sqlite3.Connection:
    """Open state.db for reading only.

    Two independent guards: the URI refuses writes at the file level, and
    `query_only` refuses them at the connection level. The former is what makes
    a write raise `OperationalError` rather than silently succeeding.
    """
    path = Path(db_path)
    if not path.is_file():
        raise FileNotFoundError(f"state.db not found: {path}")
    con = sqlite3.connect(f"file:{path.as_posix()}?mode=ro", uri=True)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA query_only = 1")
    return con


def get_session(con: sqlite3.Connection, session_id: str) -> sqlite3.Row | None:
    cols = ", ".join(SESSION_COLUMNS)
    return con.execute(
        f"SELECT {cols} FROM sessions WHERE id = ?", (session_id,)
    ).fetchone()


def all_sessions(con: sqlite3.Connection) -> list[sqlite3.Row]:
    cols = ", ".join(SESSION_COLUMNS)
    return con.execute(f"SELECT {cols} FROM sessions ORDER BY started_at").fetchall()


def session_ids_for(
    con: sqlite3.Connection,
    source: str | None = None,
    profile: str | None = None,
) -> list[str]:
    """Session ids, optionally only those from one platform and/or profile.

    Spec §7.3 scopes the export to "cyx profile and the bound QQ session", so
    `source='qqbot'` is what keeps a CLI or desktop session out of the lzt↔cyx
    record. These are Hermes' own source labels, not ours.

    `profile` is the spec's other half of that scope, and it is off by default on
    purpose: **there is no `cyx` profile yet.** The live QQ session runs under
    `profile_name = 'default'` (verified against the running store on 2026-10-02),
    so defaulting to `profile='cyx'` would select nothing and the export would go
    quietly empty — the exact failure this module's "empty list selects nothing"
    rule is designed to make loud, defeated by giving it a wrong constant. The
    callers pass a profile once one exists.
    """
    sql = "SELECT id FROM sessions"
    where: list[str] = []
    params: list[object] = []
    if source is not None:
        where.append("source = ?")
        params.append(source)
    if profile is not None:
        where.append("profile_name = ?")
        params.append(profile)
    if where:
        sql += " WHERE " + " AND ".join(where)
    return [row["id"] for row in con.execute(sql, params).fetchall()]


def sessions_with_key(con: sqlite3.Connection, session_key: str) -> list[sqlite3.Row]:
    cols = ", ".join(SESSION_COLUMNS)
    return con.execute(
        f"SELECT {cols} FROM sessions WHERE session_key = ?", (session_key,)
    ).fetchall()


def iter_messages(
    con: sqlite3.Connection,
    after_id: int = 0,
    session_ids: list[str] | None = None,
) -> list[sqlite3.Row]:
    """Messages with `id > after_id`, oldest first.

    `messages.id` is INTEGER PRIMARY KEY AUTOINCREMENT, so it is a durable
    ordering that survives compaction: compaction marks rows (`active`,
    `compacted`) and adds summary rows, it does not renumber. That is what makes
    it usable as the export cursor.

    An empty `session_ids` list selects nothing, which is the safe reading — it
    is what stops a scoped export with no matching session from falling back to
    "everything".
    """
    cols = ", ".join(MESSAGE_COLUMNS)
    sql = f"SELECT {cols} FROM messages WHERE id > ?"
    params: list[object] = [after_id]
    if session_ids is not None:
        if not session_ids:
            return []
        sql += f" AND session_id IN ({','.join('?' * len(session_ids))})"
        params.extend(session_ids)
    sql += " ORDER BY id"
    return con.execute(sql, params).fetchall()


def compute_obligation_id(session_key: str, message_ref: str, content: str) -> str:
    """Mirror of `gateway.delivery_ledger.compute_obligation_id`.

    The delivery ledger correlates an outbound reply by
    `(session_key, inbound message id, reply text)` — there is no per-message
    foreign key and only one row is retained per obligation. This is a second
    copy of that formula, which is exactly the kind of thing that drifts, so
    `tests/test_exporter.py` pins it against the real source file when the
    Hermes tree is present.
    """
    return hashlib.sha256(
        f"{session_key}|{message_ref}|{content}".encode("utf-8", "replace")
    ).hexdigest()[:24]


def obligation_state(
    con: sqlite3.Connection,
    session_key: str,
    message_ref: str,
    content: str,
) -> str | None:
    """The ledger state for this reply, or None when the ledger has no row.

    None is a meaningful answer: it means nobody recorded an obligation, which is
    not the same as "delivered". The exporter renders it as `unknown`.
    """
    if not session_key or not message_ref:
        return None
    oid = compute_obligation_id(session_key, message_ref, content)
    row = con.execute(
        "SELECT state FROM delivery_obligations WHERE obligation_id = ?", (oid,)
    ).fetchone()
    return row["state"] if row else None
