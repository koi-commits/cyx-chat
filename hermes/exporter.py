#!/usr/bin/env python3
"""Turn Hermes' native session store into conversation records (M2, issue 04).

The output has two halves, deliberately:

- **records** — structured, one per message, carrying the fields spec §7.3 fixes.
  This is what a memory worker or an audit consumes.
- **an append to the conversation log** — the same turns rendered in the exact
  form `watch.js` writes, because distill reads that file and must not be able to
  tell which runtime wrote it.

Four design decisions worth stating, because they are where the old runtime went
wrong (see `reports/baseline-cases.md`, A05/A07):

1. **Delivery state is never guessed.** The ledger correlates an outbound reply
   by `(session_key, inbound message id, reply text)`. With no row, the answer is
   `unknown` — not `accepted`. A reply that was generated and then failed to send
   must never become "something we talked about".
2. **Delivery state does not go into the log.** The log records what was said.
   Delivery resolves later, and an append-only file cannot take a claim back.
   State lives in the structured records only.
3. **The log's line format is `watch.js`'s** — `[YYYY-MM-DD HH:MM] **speaker**:
   text` under a `## YYYY-MM-DD` heading (`memory/watch.js:340-370`), on the same
   clock (see `CST`). A near-miss here is the quietest possible failure: distill
   would simply parse nothing, and the memory would stop growing with no error
   anywhere.
4. **Only conversation is exported.** Spec §7.3: tool results, commentary,
   thinking, injected prompts and recovery logs do not belong in the lzt↔cyx
   record. Rows that are none of those are skipped *and counted*
   (`excluded_rows`), so the skip is visible rather than silent.
"""

from __future__ import annotations

import json
import os
import re
import sqlite3
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Iterable

import history_reader

SCHEMA_VERSION = 1

# The log's clock. `watch.js` stamps every line with a hardcoded
# `timeZone: 'Asia/Shanghai'` (`memory/watch.js:340`), so this must be China time
# even when this machine's zone is not: otherwise the new runtime's lines land on
# a different clock from the old runtime's, and a single evening straddling
# midnight splits into two days for distill.
#
# A fixed offset rather than `ZoneInfo("Asia/Shanghai")` because the bundled
# interpreter here has no tz database — `ZoneInfoNotFoundError` on this host, and
# no `tzdata` package installed. That is not a workaround with a shelf life:
# mainland China has observed no DST since 1991, so +08:00 is exact for every
# timestamp this archive can hold.
CST = timezone(timedelta(hours=8), "Asia/Shanghai")

# The two vocabularies spec §7.3 fixes. Both are closed sets.
ACTOR_MAP = {"user": "lzt", "assistant": "cyx", "system": "system"}
ORIGIN_MAP = {"user": "qq_user", "assistant": "assistant_final", "system": "system_context"}

# The one non-empty `display_kind` that *is* the person: Hermes writes it for a
# mid-turn interjection (`agent/prompt_builder.py:567`).
STEER_DISPLAY_KIND = "steer"

# How a speaker is spelled in the log. `watch.js` writes Chinese for system
# notes (`**系统**`), so the log label and the record's `actor` differ on purpose:
# the record keeps the spec's ASCII enum, the log matches the file's history.
SPEAKER_LABEL = {"lzt": "lzt", "cyx": "cyx", "system": "系统"}

# Ledger state -> the spec's `delivery_state` enum. Note `pending`/`attempting`
# become `generated`, not a `pending` of our own: the spec's enum has no such
# value, and "generation happened, delivery unconfirmed" is exactly `generated`.
LEDGER_MAP = {
    "delivered": "accepted",
    "pending": "generated",
    "attempting": "generated",
    "failed": "failed",
    "abandoned": "failed",
}

# Marks a record as already written, so a crash-then-replay does not duplicate.
# An HTML comment, so it stays invisible in Obsidian — which opens this tree as a
# vault and must keep seeing one continuous timeline (spec §7.4).
#
# **Deliberate deviation from §7.4.** The spec says to keep `record_id`/`source_ref`
# in a *side table*. Taken literally that is less safe than this: a side table and
# a log append cannot be made atomic together, so either the table is written
# first (a crash in between makes the replay believe a message was archived when
# it was not — silent permanent loss of something lzt said) or the log is written
# first (a crash means the replay appends it twice). Reading the markers back out
# of the log itself has neither failure: the log is the thing being written, so
# the log is the thing that knows what got written.
REC_MARKER = re.compile(r"<!--\s*rec\s+(\S+?)\s*-->")
DATE_HEADING = re.compile(r"^##\s+(\d{4}-\d{2}-\d{2})\s*$", re.MULTILINE)


def _local(record: dict) -> datetime:
    """The record's instant, on the log's clock (`CST`).

    `occurred_at` is an ISO string carrying its offset, so this is a conversion
    rather than a re-interpretation — the wall-clock it yields is the same
    instant the row holds, which is what the log's `[YYYY-MM-DD HH:MM]` means.
    """
    return datetime.fromisoformat(record["occurred_at"]).astimezone(CST)


def _iso(ts: float) -> str:
    return datetime.fromtimestamp(ts, tz=timezone.utc).astimezone(CST).isoformat()


def _attachments(row: sqlite3.Row) -> list:
    """Attachments carried on the row, if any.

    Best-effort and deliberately narrow: it reads `display_metadata` and takes a
    list under an `attachments` key. It does **not** try to recognise media URLs
    inside the text, because no live row in `state.db` has shown an attachment —
    there is no sample to validate such a rule against, and an unvalidated
    pattern here would be a guess dressed as data.

    (An earlier version of this docstring claimed no live row carried
    `display_metadata` at all. That was wrong — row 1 carries
    `{"gateway_input_owner": ...}` — and is corrected here so the claim matches
    the store. What is still unseen is the `attachments` key itself.)
    """
    raw = row["display_metadata"]
    if not raw:
        return []
    try:
        data = json.loads(raw)
    except (TypeError, ValueError):
        return []
    if isinstance(data, dict) and isinstance(data.get("attachments"), list):
        return data["attachments"]
    return []


def human_visible(row: sqlite3.Row) -> bool:
    """Whether Hermes would ever show this row to a person.

    This is the producer's own rule, not ours. Two places in the Hermes tree
    state it and they agree:

    - `hermes_state_search.py:788` gates search on
      `display_kind IS NULL OR display_kind = '' OR display_kind = 'steer'` —
      "``display_kind="hidden"`` rows are model-facing scaffolding the person
      never saw; a hit would confuse" (`:173`).
    - `agent/context_compressor.py:4368` states it as doctrine — "display_kind
      rows (internal notifications, hidden scaffolding) are not human input" —
      and `:4394` adds "display_kind notices are operational traffic, not user
      intent."

    `steer` is the single non-empty value that *is* the person: a mid-turn
    interjection (`agent/prompt_builder.py:567`), which in QQ terms is lzt
    sending a second line before cyx has answered.

    Taking the rule from the writer is what makes this a reading rather than a
    guess. Reading it off *our* side would be the guess: the store here holds no
    injected row at all (every live row has `display_kind` NULL), so nothing
    local can be sampled.
    """
    kind = (row["display_kind"] or "").strip()
    return kind in ("", STEER_DISPLAY_KIND)


def classify(row: sqlite3.Row) -> tuple[str, str] | None:
    """(actor, origin) for a row, or None when it is not conversation.

    None means "this is not something either of them said" — a tool result, a
    thinking block, `session_meta`, scaffolding Hermes marks as unpaintable, or a
    role we have never seen. Spec §7.3 puts all of those outside the lzt↔cyx
    record. `excluded_rows` counts them so the omission is reported rather than
    assumed away.

    An assistant row with no text is a tool call, not speech, and is excluded for
    the same reason.

    **The `display_kind` rule is the fix for the care-injection gap.** An injected
    physio/care prompt arrives as `role='user'`, which by role alone is
    indistinguishable from lzt typing — and spec §9.4 is explicit that such a row
    must never be recorded as lzt's own words. It is now excluded here rather
    than exported under lzt's name. Note what this is *not*: it does not label an
    injection `origin='physio_delivery'`. That value exists in the spec's enum and
    is the right label for a care delivery, but nothing on the row says "this came
    from the physio path" — a real injected row has never been observed. Excluded
    is the honest reading until issue 09 produces one to read.
    """
    if not human_visible(row):
        return None
    role = row["role"]
    if role not in ACTOR_MAP:
        return None
    if role == "assistant" and not (row["content"] or "").strip():
        return None
    return ACTOR_MAP[role], ORIGIN_MAP[role]


def excluded_rows(rows: Iterable[sqlite3.Row]) -> list[sqlite3.Row]:
    """The rows `classify` rejected. Kept as a return value, not a silence."""
    return [row for row in rows if classify(row) is None]


def to_record(
    row: sqlite3.Row,
    session: sqlite3.Row | None,
    turn_id: int,
    delivery_state: str,
) -> dict:
    actor, origin = classify(row)  # type: ignore[misc]
    profile = session["profile_name"] if session else None
    return {
        "schema_version": SCHEMA_VERSION,
        # Derived from the source row, so a duplicate send (two rows, identical
        # text) stays two records while a replay (one row, seen twice) collapses.
        "record_id": f"{row['session_id']}:{row['id']}",
        "profile": profile,
        "session_id": row["session_id"],
        "turn_id": turn_id,
        "platform_message_id": row["platform_message_id"],
        "actor": actor,
        "origin": origin,
        "occurred_at": _iso(row["timestamp"]),
        "content": row["content"] or "",
        "attachments": _attachments(row),
        "delivery_state": delivery_state,
        # Spec §7.3 spells this "profile/session/message".
        "source_ref": f"{profile}/{row['session_id']}/{row['id']}",
        # Beyond the spec's set, which says "at least". Only rows
        # `human_visible` passed reach here, so in practice this field carries
        # `steer` or nothing — it is recorded so that the first real injected row
        # (see `human_visible`) can be inspected without migrating the archive.
        "display_kind": row["display_kind"],
    }


def _delivery_for(
    con: sqlite3.Connection, session_key: str | None, turn_mid: str | None, row
) -> str:
    """Delivery state for one row.

    Only outbound speech can be undelivered; everything else is `not_applicable`
    rather than a vacuous `unknown`.
    """
    actor, origin = classify(row)  # type: ignore[misc]
    if origin != "assistant_final":
        return "not_applicable"
    state = history_reader.obligation_state(
        con, session_key or "", turn_mid or "", row["content"] or ""
    )
    if state is None:
        return "unknown"
    return LEDGER_MAP.get(state, "unknown")


def build_records(con: sqlite3.Connection, rows: Iterable[sqlite3.Row]) -> list[dict]:
    """Classify rows into records, grouping them into turns.

    A turn starts at a `user` row and continues until the next one, so a reply
    and the tool traffic it caused share the id of the question that caused them.
    """
    records: list[dict] = []
    sessions: dict[str, sqlite3.Row | None] = {}
    turn_id: int | None = None
    turn_mid: str | None = None

    for row in rows:
        if classify(row) is None:
            continue
        if row["session_id"] not in sessions:
            sessions[row["session_id"]] = history_reader.get_session(con, row["session_id"])
        session = sessions[row["session_id"]]
        session_key = session["session_key"] if session else None

        if row["role"] == "user":
            turn_id = row["id"]
            turn_mid = row["platform_message_id"]
        elif turn_id is None:
            # Rows before any question (a resumed session's tail, say) still need
            # a turn to belong to; using their own id keeps it stable.
            turn_id = row["id"]
            turn_mid = None

        records.append(
            to_record(row, session, turn_id, _delivery_for(con, session_key, turn_mid, row))
        )
    return records


def render_block(record: dict) -> str:
    """One record as a block of the conversation log, in watch.js's format.

    `memory/watch.js:365-369` writes exactly:

        [2026-09-28 21:54] **lzt**: …

    and inserts a `## 2026-09-28` heading when the date changes (`:340-352`).
    Anything else here and distill reads a file it no longer understands.
    """
    label = SPEAKER_LABEL[record["actor"]]
    stamp = _local(record)
    text = record["content"]
    if record["attachments"]:
        refs = ", ".join(str(a.get("ref") or a) for a in record["attachments"]
                         if isinstance(a, dict)) or str(record["attachments"])
        text = f"{text}\n[附件: {refs}]".strip()
    head = f"[{stamp:%Y-%m-%d %H:%M}] **{label}**: {text}\n"
    return f"{head}<!--rec {record['record_id']}-->\n"


def render_entries(records: list[dict], existing_text: str) -> str:
    """The text to append for `records`, including any date heading needed.

    The heading is driven off the last heading already in the file, so a run that
    crosses midnight gets the boundary in the right place.
    """
    found = DATE_HEADING.findall(existing_text)
    last_date = found[-1] if found else None
    out: list[str] = []
    for record in records:
        day = _local(record).strftime("%Y-%m-%d")
        if day != last_date:
            out.append(f"\n\n## {day}\n\n")
            last_date = day
        out.append(render_block(record))
        out.append("\n")
    return "".join(out)


def written_record_ids(log_path: Path) -> set[str]:
    """Record ids already present in the log.

    Scanned once per run rather than tracked in state, because the failure this
    exists to survive is precisely the one where state was not written. Cost is
    one pass over the log per export.
    """
    if not log_path.is_file():
        return set()
    try:
        text = log_path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return set()
    return set(REC_MARKER.findall(text))


def load_cursor(watermark_path: Path) -> int:
    """Last exported `messages.id`, or 0.

    A corrupt or missing watermark reads as 0, which is safe: the exporter
    re-derives what it already wrote from the log, so starting over costs time
    and duplicates nothing.
    """
    if not watermark_path.is_file():
        return 0
    try:
        data = json.loads(watermark_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return 0
    value = data.get("last_message_id")
    return value if isinstance(value, int) and value >= 0 else 0


def save_cursor(watermark_path: Path, cursor: int, session_key: str | None) -> None:
    """Write the watermark atomically (tmp -> replace).

    The watermark is the one piece of state here that a crash could corrupt, and
    a half-written one would read back as 0 and re-scan the whole log.
    """
    payload = {
        "schema_version": SCHEMA_VERSION,
        "last_message_id": cursor,
        "session_key": session_key,
        "updated_at": _iso(datetime.now(tz=timezone.utc).timestamp()),
        "note": (
            "Cursor over state.db messages.id. Safe to delete: the exporter "
            "re-derives already-written records from the log's rec markers."
        ),
    }
    watermark_path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(watermark_path.parent), suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as fh:
            json.dump(payload, fh, ensure_ascii=False, indent=2)
            fh.write("\n")
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, watermark_path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def append_records(log_path: Path, records: list[dict]) -> list[dict]:
    """Append the records not already in the log. Returns what was appended."""
    log_path = Path(log_path)
    existing = log_path.read_text(encoding="utf-8", errors="replace") if log_path.is_file() else ""
    already = set(REC_MARKER.findall(existing))
    fresh = [r for r in records if r["record_id"] not in already]
    if not fresh:
        return []
    log_path.parent.mkdir(parents=True, exist_ok=True)
    with open(log_path, "a", encoding="utf-8", newline="") as fh:
        fh.write(render_entries(fresh, existing))
        fh.flush()
        os.fsync(fh.fileno())
    return fresh


def export_since(
    db_path: Path | str,
    log_path: Path | str,
    watermark_path: Path | str,
    cursor: int = 0,
    session_key: str | None = None,
    profile: str | None = None,
) -> tuple[list[dict], int]:
    """Export every conversation record after `cursor`.

    Scope (spec §7.3) is "cyx profile and the bound QQ session" — so by default
    only sessions whose `source` is `qqbot` are read. A `session_key` narrows it
    further, to one conversation, and `profile` to one profile.

    `profile` is not defaulted to `'cyx'` because that profile does not exist yet
    — the live QQ session's `profile_name` is `'default'` — so a default of
    `'cyx'` would make every export empty while looking correct. See
    `history_reader.session_ids_for`.

    Idempotent: running it twice with the same cursor returns the same records
    and appends nothing the second time.
    """
    log_path = Path(log_path)
    watermark_path = Path(watermark_path)

    con = history_reader.open_readonly(db_path)
    try:
        session_ids = history_reader.session_ids_for(con, source="qqbot", profile=profile)
        if session_key is not None:
            session_ids = [s["id"] for s in history_reader.sessions_with_key(con, session_key)]
        if not session_ids:
            return [], cursor
        rows = history_reader.iter_messages(con, after_id=cursor, session_ids=session_ids)
        records = build_records(con, rows)
        last = history_reader.get_session(con, rows[-1]["session_id"]) if rows else None
        key = last["session_key"] if last else None
    finally:
        con.close()

    append_records(log_path, records)

    new_cursor = max((row["id"] for row in rows), default=cursor)
    if rows:
        save_cursor(watermark_path, new_cursor, key)
    return records, new_cursor
