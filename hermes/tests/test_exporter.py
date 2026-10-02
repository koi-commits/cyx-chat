"""Tests for the native session exporter (issue 04, spec §7.3/§7.4).

Run:  python -m unittest discover -s hermes/tests -t hermes
      (from D:\\Claude code\\cyx-chat)

The cases here are the ones M0 found to be traps, so they are written as
failures-before-fixes rather than as coverage:

  A05  a >500-character message must survive whole (the file-based gateway hook
       truncates at 500; the exporter must not be built on that path)
  A06  lzt sending the same line twice is two records, and a crash-then-replay
       adds none
  A07  text that was generated but not delivered is never recorded as delivered
  A08  *the watermark half only* — after a partial run the cursor must be
       explicable. A08's other half (distill backs off after a failure and
       catches up) is the memory worker's, not this file's, and is not covered
       here.

Everything runs against a throwaway SQLite file built here. Nothing touches the
real state.db or the real memory tree.
"""

from __future__ import annotations

import json
import re
import sqlite3
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import exporter  # noqa: E402
import history_reader  # noqa: E402

# The subset of the real state.db shape the exporter reads. Copied from the live
# schema dump in reports/state-schema.txt, trimmed to the columns in play.
SCHEMA = """
CREATE TABLE sessions (
    id TEXT PRIMARY KEY, source TEXT NOT NULL, user_id TEXT, session_key TEXT,
    chat_id TEXT, chat_type TEXT, profile_name TEXT, transport_profile TEXT,
    started_at REAL NOT NULL, ended_at REAL, message_count INTEGER DEFAULT 0
);
CREATE TABLE messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, role TEXT NOT NULL,
    content TEXT, tool_call_id TEXT, tool_calls TEXT, tool_name TEXT,
    timestamp REAL NOT NULL, finish_reason TEXT, platform_message_id TEXT,
    observed INTEGER DEFAULT 0, active INTEGER NOT NULL DEFAULT 1,
    compacted INTEGER NOT NULL DEFAULT 0, api_content TEXT, display_kind TEXT,
    display_metadata TEXT, message_uid TEXT
);
CREATE TABLE delivery_obligations (
    obligation_id TEXT PRIMARY KEY, session_key TEXT NOT NULL, platform TEXT NOT NULL,
    chat_id TEXT NOT NULL, thread_id TEXT, content TEXT NOT NULL, state TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0, created_at REAL NOT NULL, updated_at REAL NOT NULL,
    owner_pid INTEGER, owner_started_at INTEGER, last_error TEXT, adapter_profile TEXT
);
"""

# Synthetic. The live values are lzt's openid and a real platform message id;
# neither belongs in a committed file, and the fixture proves the same things
# without them. Their *shapes* are what matter here — a 32-hex openid and a
# `ROBOT1.0_…` message id — so those are reproduced.
OPENID = "0123456789ABCDEF0123456789ABCDEF"
SESSION_KEY = f"agent:main:qqbot:dm:{OPENID}"
INBOUND_MID = "ROBOT1.0_SYNTHETIC00000000000000000000000000000"

# Building the fixture's ledger rows deliberately reuses
# `history_reader.compute_obligation_id` rather than re-implementing it. An
# earlier version of this file carried its own copy, and it had already drifted
# from the real one (it dropped the `"replace"` argument) — which is the exact
# failure `test_obligation_id_pin.py` exists to prevent, sitting inside the file
# that documents the doctrine.
#
# The division of labour: that pin proves the formula matches the gateway's; the
# tests here prove the *correlation* logic around it. Please do not restore an
# independent copy here for "independence" — it buys nothing and drifts.
obligation_id = history_reader.compute_obligation_id


class Fixture:
    """A throwaway state.db plus a memory tree to export into."""

    def __init__(self, root: Path):
        self.root = root
        self.db = root / "state.db"
        self.log = root / "cyx-conversation-log.md"
        self.log.write_text("# conversation log\n", encoding="utf-8")
        self.con = sqlite3.connect(self.db)
        self.con.executescript(SCHEMA)
        self.con.execute(
            "INSERT INTO sessions (id, source, user_id, session_key, chat_id, chat_type,"
            " profile_name, transport_profile, started_at) VALUES (?,?,?,?,?,?,?,?,?)",
            ("s1", "qqbot", OPENID, SESSION_KEY,
             OPENID, "dm", "default", "default", 1000.0),
        )
        self.con.commit()

    def session(self, sid, source, *, profile="default", key=None):
        self.con.execute(
            "INSERT INTO sessions (id, source, session_key, profile_name,"
            " started_at) VALUES (?,?,?,?,?)",
            (sid, source, key, profile, 1000.0))
        self.con.commit()

    def msg(self, role, content, *, platform_message_id=None, ts=1000.0,
            display_metadata=None, display_kind=None, tool_name=None, session="s1"):
        cur = self.con.execute(
            "INSERT INTO messages (session_id, role, content, timestamp, platform_message_id,"
            " display_metadata, display_kind, tool_name) VALUES (?,?,?,?,?,?,?,?)",
            (session, role, content, ts, platform_message_id, display_metadata,
             display_kind, tool_name),
        )
        self.con.commit()
        return cur.lastrowid

    def obligation(self, inbound_mid, content, state, *, session_key=SESSION_KEY,
                   last_error=None):
        self.con.execute(
            "INSERT INTO delivery_obligations (obligation_id, session_key, platform, chat_id,"
            " content, state, created_at, updated_at, last_error) VALUES (?,?,?,?,?,?,?,?,?)",
            (obligation_id(session_key, inbound_mid, content), session_key, "qqbot",
             OPENID, content, state, 1002.0, 1003.0, last_error),
        )
        self.con.commit()

    def close(self):
        self.con.close()


class ExporterTestCase(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.fx = Fixture(self.root)
        self.watermark = self.root / "watermark.json"

    def tearDown(self):
        self.fx.close()
        self._tmp.cleanup()

    def export(self, cursor=None):
        return exporter.export_since(
            db_path=self.fx.db,
            log_path=self.fx.log,
            watermark_path=self.watermark,
            cursor=cursor if cursor is not None else exporter.load_cursor(self.watermark),
        )


class TestReading(ExporterTestCase):
    def test_reader_is_read_only(self):
        """The reader must be incapable of writing: a query-only connection."""
        con = history_reader.open_readonly(self.fx.db)
        try:
            with self.assertRaises(sqlite3.OperationalError):
                con.execute("INSERT INTO sessions (id, source, started_at) VALUES ('x','y',1)")
        finally:
            con.close()

    def test_plain_exchange_yields_two_records(self):
        self.fx.msg("user", "hi", platform_message_id=INBOUND_MID, ts=1000.0)
        self.fx.msg("assistant", "你好呀", ts=1002.0)
        records, cursor = self.export()
        self.assertEqual([r["actor"] for r in records], ["lzt", "cyx"])
        self.assertEqual([r["origin"] for r in records], ["qq_user", "assistant_final"])
        self.assertEqual(cursor, 2)

    def test_session_meta_rows_are_not_conversation(self):
        """Real data shows a `session_meta` role. It is not something anyone said."""
        self.fx.msg("user", "hi", platform_message_id=INBOUND_MID)
        self.fx.msg("assistant", "你好")
        self.fx.msg("session_meta", "")
        records, _ = self.export()
        self.assertEqual(len(records), 2)

    def test_system_rows_are_context_not_speech(self):
        """watch.js writes `**系统**` notes into the log, so they are in scope.

        They are the one non-conversational thing the old runtime *does* record —
        an outage note is something worth keeping. Its origin is `system_context`,
        which is what stops it being read as either person talking.
        """
        self.fx.msg("user", "hi", platform_message_id=INBOUND_MID)
        self.fx.msg("system", "cyx 掉线了一段")
        records, _ = self.export()
        self.assertEqual(records[1]["actor"], "system")
        self.assertEqual(records[1]["origin"], "system_context")

    def test_non_conversation_rows_are_excluded_and_counted(self):
        """Spec §7.3 keeps tool traffic out of the lzt↔cyx record.

        The M0 shape for this was to keep unknown rows and label them `unknown`.
        The spec's `actor`/`origin` are closed enums with no room for that, and
        §7.3 says thinking, tool results and commentary do not belong. So they are
        dropped — but *counted*, so the drop is reported rather than assumed.
        """
        self.fx.msg("user", "hi", platform_message_id=INBOUND_MID)
        self.fx.msg("something_new", "…")
        records, _ = self.export()
        self.assertEqual(len(records), 1)
        con = history_reader.open_readonly(self.fx.db)
        try:
            rows = history_reader.iter_messages(con)
        finally:
            con.close()
        self.assertEqual(len(exporter.excluded_rows(rows)), 1,
                         "the dropped row must be countable, not silently gone")

    def test_tool_traffic_is_not_attributed_to_a_person(self):
        self.fx.msg("user", "查一下", platform_message_id=INBOUND_MID)
        self.fx.msg("assistant", "", tool_name="search_files")
        self.fx.msg("tool", "3 matches", tool_name="search_files")
        records, _ = self.export()
        self.assertEqual([r["actor"] for r in records], ["lzt"],
                         "a tool result and the empty assistant call must not be "
                         "recorded as things a person said")
        self.assertNotIn("tool", {r["actor"] for r in records})

    def test_only_the_qq_session_is_in_scope(self):
        """Spec §7.3: the export is the cyx profile and the bound QQ session."""
        self.fx.session("cli-1", "cli", key="agent:main:cli:local")
        self.fx.msg("user", "hi", platform_message_id=INBOUND_MID)
        self.fx.msg("assistant", "你好")
        self.fx.msg("user", "typing to myself in the cli", session="cli-1")
        records, _ = self.export()
        self.assertEqual(len(records), 2)
        self.assertEqual({r["session_id"] for r in records}, {"s1"})

    def test_scoping_by_session_key_narrows_further(self):
        self.fx.session("qq-2", "qqbot", key="agent:main:qqbot:dm:OTHER")
        self.fx.msg("user", "hi", platform_message_id=INBOUND_MID)
        self.fx.msg("user", "other chat", session="qq-2")
        records, _ = exporter.export_since(
            db_path=self.fx.db, log_path=self.fx.log,
            watermark_path=self.watermark, cursor=0, session_key=SESSION_KEY)
        self.assertEqual([r["session_id"] for r in records], ["s1"])


class TestInjectedRowsAreNotLzt(ExporterTestCase):
    """Spec §9.4: an injected prompt must never be recorded as lzt's own words.

    A proactive care message arrives as `role='user'`, so `role` alone cannot tell
    it from lzt typing. The rule used here is Hermes' own
    (`hermes_state_search.py:788`, `agent/context_compressor.py:4368`) rather than
    one invented here — see `exporter.human_visible`.

    These cases are written against the rule, not against a sample: the live store
    has no injected row (all three of its rows have `display_kind` NULL), so there
    is nothing local to copy a sample from.
    """

    def test_an_injected_prompt_is_not_recorded_as_lzt(self):
        self.fx.msg("user", "hi", platform_message_id=INBOUND_MID)
        self.fx.msg("assistant", "在的")
        self.fx.msg("user", "【生理感知】主人静坐超过 2 小时了", display_kind="internal_notification")
        records, _ = self.export()
        self.assertEqual([r["actor"] for r in records], ["lzt", "cyx"],
                         "an injected care prompt is not lzt speaking")
        self.assertNotIn("主人静坐", self.fx.log.read_text(encoding="utf-8"),
                         "it must not reach the log either — distill reads that")

    def test_the_dropped_injection_is_counted_not_silent(self):
        self.fx.msg("user", "hi", platform_message_id=INBOUND_MID)
        self.fx.msg("user", "injected", display_kind="internal_notification")
        con = history_reader.open_readonly(self.fx.db)
        try:
            rows = history_reader.iter_messages(con)
        finally:
            con.close()
        self.assertEqual(len(exporter.excluded_rows(rows)), 1,
                         "the dropped injection must be countable")

    def test_a_steer_row_is_still_lzt(self):
        """`steer` is the one non-empty kind that *is* the person.

        In QQ terms it is lzt sending a second line before cyx has answered — his
        words, and dropping them would lose real conversation.
        """
        self.fx.msg("user", "等一下", platform_message_id=INBOUND_MID,
                    display_kind="steer")
        records, _ = self.export()
        self.assertEqual([r["actor"] for r in records], ["lzt"])
        self.assertIn("等一下", self.fx.log.read_text(encoding="utf-8"))

    def test_hidden_scaffolding_is_not_attributed_to_cyx(self):
        """Non-empty `display_kind` on an assistant row is unpaintable too.

        `hermes_state_common.py:128`: such rows are "model-facing scaffolding the
        gateway never paints" — so lzt never saw it and it is not something cyx
        said. Content is non-empty here on purpose, so the exclusion cannot be
        riding on the empty-reply rule.
        """
        self.fx.msg("user", "hi", platform_message_id=INBOUND_MID)
        self.fx.msg("assistant", "internal scaffolding", display_kind="hidden")
        records, _ = self.export()
        self.assertEqual([r["actor"] for r in records], ["lzt"])

    def test_the_rule_comes_from_the_producer_not_from_a_guess(self):
        """The predicate is pinned to the Hermes source that states it.

        Without this, `human_visible` could be relaxed to `return True` and every
        case above would still read as a pass built on a rule nobody could point
        to. The anchor is the search gate, which is the same rule in code.
        """
        for tree in (Path(r"C:\Users\ko'i\AppData\Local\hermes\hermes-agent"),
                     Path(r"D:\Hermes")):
            gate = tree / "hermes_state_search.py"
            if not gate.is_file():
                continue
            with self.subTest(tree=str(tree)):
                source = gate.read_text(encoding="utf-8", errors="replace")
                self.assertIn("display_kind IS NULL OR display_kind = '' "
                              "OR display_kind = 'steer'", source,
                              "Hermes' own human-facing rule changed; re-read it "
                              "and update exporter.human_visible, then this pin")


class TestScope(ExporterTestCase):
    def test_a_profile_filter_selects_by_profile_name(self):
        """Spec §7.3 scopes the export by profile as well as by platform.

        The default is deliberately *not* `profile='cyx'`: that profile does not
        exist yet, so defaulting to it would make every export silently empty.
        """
        self.fx.session("qq-2", "qqbot", profile="other", key="agent:other:qqbot:dm:X")
        self.fx.msg("user", "hi", platform_message_id=INBOUND_MID)
        self.fx.msg("user", "elsewhere", session="qq-2")
        both, _ = self.export()
        self.assertEqual(len(both), 2, "no profile filter means both profiles")
        only_default, _ = exporter.export_since(
            db_path=self.fx.db, log_path=self.fx.log, watermark_path=self.watermark,
            cursor=0, profile="default")
        self.assertEqual([r["session_id"] for r in only_default], ["s1"])


class TestContentFidelity(ExporterTestCase):
    """A05: nothing may be quietly shortened."""

    def test_long_message_survives_whole(self):
        long_text = "很长的一段话。" * 200  # ~1400 chars
        self.assertGreater(len(long_text), 500)
        self.fx.msg("user", "hi", platform_message_id=INBOUND_MID)
        self.fx.msg("assistant", long_text)
        records, _ = self.export()
        assistant = [r for r in records if r["actor"] == "cyx"][0]
        self.assertEqual(assistant["content"], long_text)
        self.assertGreater(len(assistant["content"]), 500)

    def test_attachments_come_from_display_metadata(self):
        meta = json.dumps({"attachments": [{"kind": "image", "ref": "sticker://a/b"}]})
        self.fx.msg("user", "[图片]", platform_message_id=INBOUND_MID,
                    display_metadata=meta)
        records, _ = self.export()
        self.assertEqual(records[0]["attachments"],
                         [{"kind": "image", "ref": "sticker://a/b"}])

    def test_unparseable_display_metadata_does_not_crash(self):
        self.fx.msg("user", "hi", platform_message_id=INBOUND_MID,
                    display_metadata="{not json")
        records, _ = self.export()
        self.assertEqual(records[0]["attachments"], [])


class TestIdempotency(ExporterTestCase):
    """A06: two real sends are two records; a replay adds none."""

    def test_identical_text_sent_twice_is_two_records(self):
        self.fx.msg("user", "在吗", platform_message_id="msg-A", ts=1000.0)
        self.fx.msg("assistant", "在的", ts=1001.0)
        self.fx.msg("user", "在吗", platform_message_id="msg-A", ts=1002.0)
        self.fx.msg("assistant", "在的", ts=1003.0)
        records, _ = self.export()
        self.assertEqual(len(records), 4)
        self.assertEqual(len({r["record_id"] for r in records}), 4,
                         "record ids must be derived from the source row, not the content")

    def test_replay_after_crash_writes_nothing_extra(self):
        self.fx.msg("user", "hi", platform_message_id=INBOUND_MID)
        self.fx.msg("assistant", "你好")
        records, cursor = self.export()
        first = self.fx.log.read_text(encoding="utf-8")

        # Crash before the watermark advanced, then re-run with the stale cursor.
        again, cursor2 = self.export(cursor=0)
        self.assertEqual(len(again), len(records))
        self.assertEqual(cursor2, cursor)
        # The log must not have grown: same records, recognised as already written.
        self.assertEqual(self.fx.log.read_text(encoding="utf-8"), first)

    def test_watermark_advances_monotonically(self):
        self.fx.msg("user", "a", platform_message_id="m1")
        _, c1 = self.export()
        self.fx.msg("assistant", "b")
        records, c2 = self.export()
        self.assertEqual(len(records), 1)
        self.assertGreater(c2, c1)


class TestDeliveryState(ExporterTestCase):
    """A07: generated is not delivered. The enum is spec §7.3's."""

    ALLOWED = {"not_applicable", "generated", "accepted", "failed", "unknown"}

    def test_every_state_is_in_the_spec_enum(self):
        self.fx.msg("user", "hi", platform_message_id=INBOUND_MID)
        self.fx.msg("assistant", "你好")
        self.fx.obligation(INBOUND_MID, "你好", "pending")
        records, _ = self.export()
        self.assertEqual({r["delivery_state"] for r in records} - self.ALLOWED, set())

    def test_no_obligation_row_means_unknown(self):
        self.fx.msg("user", "hi", platform_message_id=INBOUND_MID)
        self.fx.msg("assistant", "你好")
        records, _ = self.export()
        assistant = [r for r in records if r["actor"] == "cyx"][0]
        self.assertEqual(assistant["delivery_state"], "unknown",
                         "absence of evidence must not read as delivered")

    def test_delivered_obligation_maps_to_accepted(self):
        self.fx.msg("user", "hi", platform_message_id=INBOUND_MID)
        self.fx.msg("assistant", "你好")
        self.fx.obligation(INBOUND_MID, "你好", "delivered")
        records, _ = self.export()
        assistant = [r for r in records if r["actor"] == "cyx"][0]
        self.assertEqual(assistant["delivery_state"], "accepted")

    def test_failed_obligation_is_not_accepted(self):
        self.fx.msg("user", "hi", platform_message_id=INBOUND_MID)
        self.fx.msg("assistant", "你好")
        self.fx.obligation(INBOUND_MID, "你好", "failed", last_error="4009 timeout")
        records, _ = self.export()
        assistant = [r for r in records if r["actor"] == "cyx"][0]
        self.assertEqual(assistant["delivery_state"], "failed")

    def test_in_flight_obligation_is_generated_not_pending(self):
        """The spec's enum has `generated`, not `pending`; an in-flight reply is
        generated-but-unconfirmed, which is exactly what `generated` means."""
        self.fx.msg("user", "hi", platform_message_id=INBOUND_MID)
        self.fx.msg("assistant", "你好")
        self.fx.obligation(INBOUND_MID, "你好", "pending")
        records, _ = self.export()
        assistant = [r for r in records if r["actor"] == "cyx"][0]
        self.assertEqual(assistant["delivery_state"], "generated")

    def test_attempting_obligation_is_generated(self):
        self.fx.msg("user", "hi", platform_message_id=INBOUND_MID)
        self.fx.msg("assistant", "你好")
        self.fx.obligation(INBOUND_MID, "你好", "attempting")
        records, _ = self.export()
        assistant = [r for r in records if r["actor"] == "cyx"][0]
        self.assertEqual(assistant["delivery_state"], "generated")

    def test_inbound_rows_have_no_delivery_concept(self):
        self.fx.msg("user", "hi", platform_message_id=INBOUND_MID)
        records, _ = self.export()
        self.assertEqual(records[0]["delivery_state"], "not_applicable")

    def test_obligation_for_a_different_turn_does_not_attach(self):
        """Same reply text, different inbound message ⇒ a different obligation."""
        self.fx.msg("user", "hi", platform_message_id="msg-A")
        self.fx.msg("assistant", "你好")
        self.fx.obligation("msg-B", "你好", "delivered")
        records, _ = self.export()
        assistant = [r for r in records if r["actor"] == "cyx"][0]
        self.assertEqual(assistant["delivery_state"], "unknown")


class TestRecordShape(ExporterTestCase):
    def test_record_has_every_field_the_spec_names(self):
        self.fx.msg("user", "hi", platform_message_id=INBOUND_MID)
        records, _ = self.export()
        required = {
            "schema_version", "record_id", "profile", "session_id", "turn_id",
            "platform_message_id", "actor", "origin", "occurred_at", "content",
            "attachments", "delivery_state", "source_ref",
        }
        self.assertEqual(required - set(records[0]), set())

    def test_actor_and_origin_stay_inside_the_spec_enums(self):
        self.fx.msg("user", "hi", platform_message_id=INBOUND_MID)
        self.fx.msg("assistant", "你好")
        self.fx.msg("system", "note")
        records, _ = self.export()
        self.assertEqual({r["actor"] for r in records} - {"lzt", "cyx", "system"}, set())
        self.assertEqual({r["origin"] for r in records}
                         - {"qq_user", "assistant_final", "physio_delivery",
                            "system_context"}, set())

    def test_source_ref_is_profile_slash_session_slash_message(self):
        self.fx.msg("user", "hi", platform_message_id=INBOUND_MID)
        records, _ = self.export()
        self.assertEqual(records[0]["source_ref"], "default/s1/1")

    def test_turn_id_groups_a_reply_with_its_question(self):
        self.fx.msg("user", "hi", platform_message_id=INBOUND_MID)
        self.fx.msg("assistant", "你好")
        self.fx.msg("user", "again", platform_message_id="msg-B")
        self.fx.msg("assistant", "在")
        records, _ = self.export()
        turns = [r["turn_id"] for r in records]
        self.assertEqual(turns[0], turns[1])
        self.assertNotEqual(turns[1], turns[2])
        self.assertEqual(turns[2], turns[3])

    def test_occurred_at_is_a_zone_aware_iso_timestamp(self):
        """`timestamp` is epoch seconds; the record must carry a real instant.

        A naive string would be ambiguous the moment anything reads it from
        another machine, so the offset is required, not decorative.
        """
        self.fx.msg("user", "hi", platform_message_id=INBOUND_MID, ts=1000.0)
        self.fx.msg("assistant", "你好", ts=1002.5)
        records, _ = self.export()
        first = datetime.fromisoformat(records[0]["occurred_at"])
        second = datetime.fromisoformat(records[1]["occurred_at"])
        self.assertIsNotNone(first.tzinfo, "occurred_at must carry an offset")
        self.assertEqual(first.timestamp(), 1000.0)
        self.assertLess(first, second, "ordering must follow the source timestamps")


class TestLogFormat(ExporterTestCase):
    """The log must be what watch.js would have written.

    This is the quietest failure the migration can have: distill parses the log,
    so a format that is merely *close* makes the memory stop growing with no
    error raised anywhere.
    """

    def test_a_line_is_timestamped_and_attributed(self):
        self.fx.msg("user", "在吗", platform_message_id=INBOUND_MID, ts=1000.0)
        self.fx.msg("assistant", "在的", ts=1060.0)
        self.export()
        text = self.fx.log.read_text(encoding="utf-8")
        self.assertRegex(text, re.compile(r"^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}\] \*\*lzt\*\*: 在吗$", re.MULTILINE))
        self.assertRegex(text, re.compile(r"^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}\] \*\*cyx\*\*: 在的$", re.MULTILINE))

    def test_a_date_heading_precedes_the_entries(self):
        self.fx.msg("user", "hi", platform_message_id=INBOUND_MID, ts=1000.0)
        self.export()
        text = self.fx.log.read_text(encoding="utf-8")
        self.assertRegex(text, re.compile(r"^## \d{4}-\d{2}-\d{2}$", re.MULTILINE))
        heading = re.search(r"^## \d{4}-\d{2}-\d{2}$", text, re.MULTILINE)
        entry = re.search(r"^\[\d{4}-\d{2}-\d{2}", text, re.MULTILINE)
        self.assertLess(heading.start(), entry.start(),
                        "the heading must come before the day's first entry")

    def test_a_system_note_uses_the_chinese_speaker_label(self):
        """watch.js writes `**系统**`; a record's actor stays the ASCII `system`."""
        self.fx.msg("system", "cyx 掉线了一段")
        records, _ = self.export()
        self.assertEqual(records[0]["actor"], "system")
        self.assertIn("**系统**:", self.fx.log.read_text(encoding="utf-8"))

    def test_the_date_heading_is_not_repeated_within_a_day(self):
        self.fx.msg("user", "a", platform_message_id="m1", ts=1000.0)
        self.fx.msg("user", "b", platform_message_id="m2", ts=1200.0)
        self.export()
        text = self.fx.log.read_text(encoding="utf-8")
        self.assertEqual(len(re.findall(r"^## \d{4}-\d{2}-\d{2}$", text, re.MULTILINE)), 1)

    def test_a_new_day_gets_its_own_heading(self):
        day1 = datetime(2026, 9, 28, 21, 54).timestamp()
        day2 = datetime(2026, 9, 29, 9, 0).timestamp()
        self.fx.msg("user", "a", platform_message_id="m1", ts=day1)
        self.export()
        self.fx.msg("user", "b", platform_message_id="m2", ts=day2)
        self.export()
        text = self.fx.log.read_text(encoding="utf-8")
        self.assertEqual(len(re.findall(r"^## \d{4}-\d{2}-\d{2}$", text, re.MULTILINE)), 2)

    def test_append_does_not_rewrite_earlier_bytes(self):
        original = self.fx.log.read_bytes()
        self.fx.msg("user", "hi", platform_message_id=INBOUND_MID)
        self.export()
        after = self.fx.log.read_bytes()
        self.assertTrue(after.startswith(original),
                        "the log is append-only; earlier bytes must be untouched")

    def test_the_stamp_is_china_time_wherever_this_runs(self):
        """watch.js stamps `Asia/Shanghai` hardcoded, so this must too.

        A machine-local stamp would put the new runtime's lines on a different
        clock from the old runtime's — and an evening straddling midnight would
        split into two days for distill. The instant is chosen so that UTC and CST
        fall on different dates, which is where the two readings disagree.
        """
        cst = timezone(timedelta(hours=8), "Asia/Shanghai")
        instant = datetime(2026, 9, 28, 1, 30, tzinfo=cst)  # = 2026-09-27 17:30 UTC
        self.fx.msg("user", "夜深了", platform_message_id=INBOUND_MID,
                    ts=instant.timestamp())
        records, _ = self.export()
        self.assertTrue(records[0]["occurred_at"].endswith("+08:00"),
                        f"occurred_at must carry the log's offset, got "
                        f"{records[0]['occurred_at']}")
        text = self.fx.log.read_text(encoding="utf-8")
        self.assertIn("[2026-09-28 01:30]", text)
        self.assertIn("## 2026-09-28", text,
                      "the day heading must be the China-time day, not the UTC one")

    def test_no_stamp_falls_back_to_the_machine_zone(self):
        """The case above cannot fail on a host that *is* UTC+8 — this is the half
        that bites everywhere, including China.

        `datetime.astimezone()` with no argument is the exact construct that made
        the old code host-dependent, so its absence is the thing to assert. A
        comment mentioning it does not count, so the search is for the call.
        """
        source = (Path(__file__).resolve().parent.parent / "exporter.py").read_text(
            encoding="utf-8", errors="replace")
        self.assertIsNone(
            re.search(r"\.astimezone\(\s*\)", source),
            "a bare astimezone() re-introduces the machine's zone; the log's clock "
            "is CST (`exporter.CST`)",
        )
        self.assertEqual(exporter.CST.utcoffset(None), timedelta(hours=8))

    def test_cursor_file_records_what_it_means(self):
        self.fx.msg("user", "hi", platform_message_id=INBOUND_MID)
        self.export()
        data = json.loads(self.watermark.read_text(encoding="utf-8"))
        self.assertEqual(data["last_message_id"], 1)
        self.assertIn("session_key", data)


class TestLogFormatIsPinnedToWatchJs(unittest.TestCase):
    """Pin the format to the producer.

    The template now exists in two places — `memory/watch.js` writes it and
    `exporter.render_block` reproduces it — and two copies of one rule drift. This
    repo has already lost a day to exactly that (a shared `OK_RE` where only one
    copy was updated), so the copy is anchored to the original.

    The pin reads the real source rather than importing watch.js, which starts a
    daemon on import. It anchors on whole lines of code, so a mention in a comment
    cannot satisfy it.
    """

    WATCH_JS = Path(__file__).resolve().parents[2] / "memory" / "watch.js"

    # Copied from memory/watch.js on 2026-10-02. Must match whole source lines.
    TEMPLATES = [
        "entry += `[${lztTs}] **lzt**: ${pair.lzt}\\n`;",
        "entry += `[${cyxTs}] **cyx**: ${pair.cyx}\\n`;",
    ]

    def setUp(self):
        if not self.WATCH_JS.is_file():
            self.skipTest(f"pin requires {self.WATCH_JS}")

    @staticmethod
    def code_lines(source: str) -> list[str]:
        """The source's lines that are code rather than prose.

        `assertIn(template, source)` would be satisfied by a comment quoting the
        template, which is a pin that means "these characters occur somewhere in
        the file" rather than "watch.js still writes this". This project has
        already shipped that bug once — the obligation-id pin accepted a docstring
        until a mutation caught it — so the same anchoring rule is applied here.
        """
        out: list[str] = []
        for line in source.splitlines():
            stripped = line.strip()
            if not stripped or stripped.startswith(("//", "/*", "*", "#")):
                continue
            out.append(stripped)
        return out

    def test_watch_js_still_writes_this_shape(self):
        source = self.WATCH_JS.read_text(encoding="utf-8", errors="replace")
        lines = self.code_lines(source)
        for template in self.TEMPLATES:
            self.assertIn(
                template, lines,
                "memory/watch.js no longer writes the log line exporter.render_block "
                "reproduces. Update the renderer to match, then update this pin.",
            )

    def test_the_pin_bites(self):
        """The anchoring rule must reject prose that quotes a template.

        Asserts against the rule's own output rather than against a literal: a
        decoy string compared with `assertNotIn` would only exercise Python's `in`
        and would keep passing if `code_lines` were gutted.
        """
        quoted = "\n".join(f"// {template}" for template in self.TEMPLATES)
        lines = self.code_lines(quoted)
        for template in self.TEMPLATES:
            self.assertNotIn(template, lines,
                             "a comment quoting the template must not satisfy the pin")
        # And the rule must not be vacuously rejecting everything.
        written = "\n".join(self.TEMPLATES)
        self.assertEqual(len(self.code_lines(written)), len(self.TEMPLATES))


if __name__ == "__main__":
    unittest.main(verbosity=2)
