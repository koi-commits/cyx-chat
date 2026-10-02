"""Pin the mirrored obligation-id formula against Hermes' own source.

`history_reader.compute_obligation_id` is a *second copy* of a formula that lives
in `gateway/delivery_ledger.py`. Two copies of one rule drift: this codebase has
already been bitten by exactly that (a shared `OK_RE` where only one of the two
copies was updated, and the missed copy was wrong for a day).

So the copy is pinned to the original. The pin reads the real source file rather
than importing it — importing the gateway pulls in far more than one hash
function — and it anchors on a whole line of code, not a bare identifier, so a
mention in a comment cannot satisfy it.

That formula exists in **two trees** on this machine: the development checkout and
the installed copy that actually runs. The live install is the primary target,
because it is the code a drifted mirror would actually disagree with; the checkout
is a fallback and a second witness. Every tree that is present must carry the
pinned line, and when both are present the two must carry the same one.

When neither tree is present the pin skips rather than passes: a skipped pin is
visibly unproven, a silently-passing one is not.
"""

from __future__ import annotations

import re
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import history_reader  # noqa: E402

DEV_TREE = Path(r"D:\Hermes")
LIVE_TREE = Path(r"C:\Users\ko'i\AppData\Local\hermes\hermes-agent")

# Live install first — it is the code that runs, so it is the one a drifted mirror
# actually breaks against. `D:\Hermes` is the dev checkout, kept as a fallback.
TREES = (LIVE_TREE, DEV_TREE)
LEDGER_REL = Path("gateway") / "delivery_ledger.py"

# The exact expression the original computes, copied from the source on
# 2026-10-02 (code_sha a3b56cac95…). Must match a whole source line.
ORIGINAL_EXPRESSION = 'hashlib.sha256(f"{session_key}|{message_ref}|{content}".encode("utf-8", "replace")).hexdigest()[:24]'


def present_ledgers() -> list[Path]:
    """Every tree that is actually installed here, live install first."""
    return [tree / LEDGER_REL for tree in TREES if (tree / LEDGER_REL).is_file()]


# A line that *uses* the expression as a value: `return <expr>` or `<name> = <expr>`.
# This is what makes the anchor a line of code rather than a mention of one.
CODE_LINE = re.compile(r"^\s*(?:return\b|[A-Za-z_][\w.\[\]]*\s*=)")


def formula_lines(path: Path) -> list[str]:
    """Source lines of `path` that *compute* the pinned formula.

    The doctrine this file states is that the pin anchors on a line of code, not a
    bare identifier. So a mention of the expression is not enough — it must be used
    as a value. Prose is the reason: a comment or a docstring quoting the formula
    (for instance this migration's own notes, if they were ever pasted into the
    ledger) must not be able to satisfy the pin.

    A refactor that splits the computation across two lines takes the expression off
    any single line and turns this red. That is intended: the pin is meant to fail
    loudly for a human to re-read, not to keep passing for a formula nobody checked.
    """
    text = path.read_text(encoding="utf-8", errors="replace")
    return [
        line.strip()
        for line in text.splitlines()
        if ORIGINAL_EXPRESSION in line and CODE_LINE.match(line)
    ]


class TestFormulaIsPinned(unittest.TestCase):
    def setUp(self):
        self.ledgers = present_ledgers()
        if not self.ledgers:
            self.skipTest(f"pin requires a Hermes tree at {LIVE_TREE} or {DEV_TREE}")

    def test_ledger_still_computes_the_id_we_mirror(self):
        for ledger in self.ledgers:
            with self.subTest(ledger=str(ledger)):
                self.assertTrue(
                    formula_lines(ledger),
                    f"{ledger} no longer computes the obligation id the way "
                    "history_reader.compute_obligation_id does. Update the mirror in "
                    "history_reader.py to match, then update this pin.",
                )

    def test_both_trees_carry_the_same_formula(self):
        """The dev checkout and the installed copy must not have drifted apart.

        Only the formula line is compared, not whole files: the two trees are
        allowed to differ elsewhere without tripping this.
        """
        if len(self.ledgers) < 2:
            self.skipTest("only one Hermes tree present — nothing to cross-check")
        first, second = self.ledgers[0], self.ledgers[1]
        self.assertEqual(
            formula_lines(first),
            formula_lines(second),
            f"the obligation-id formula differs between {first} and {second}; the "
            "mirror can only match one of them",
        )

    def test_our_function_matches_the_pinned_formula(self):
        """Agreement on a concrete input, not just on the source text.

        The values are synthetic on purpose. A real session key carries lzt's
        openid and a real message ref is a live platform id, and neither belongs
        in a file that gets committed and quoted in reports — the agreement this
        test proves does not depend on the values being real.
        """
        import hashlib
        session_key = "agent:main:qqbot:dm:0123456789ABCDEF0123456789ABCDEF"
        message_ref = "ROBOT1.0_SYNTHETIC00000000000000000000000000000"
        content = "Hi! What can I help you with?"
        expected = hashlib.sha256(
            f"{session_key}|{message_ref}|{content}".encode("utf-8", "replace")
        ).hexdigest()[:24]
        self.assertEqual(
            history_reader.compute_obligation_id(session_key, message_ref, content),
            expected,
        )
        self.assertEqual(len(expected), 24)

    def test_the_pin_bites(self):
        """A source computing a *different* formula must not satisfy the pin.

        This runs `formula_lines` over a real decoy file rather than comparing two
        literals: `assertNotIn(ORIGINAL_EXPRESSION, decoy_string)` would only
        exercise Python's `in`, and would keep passing if `formula_lines` were
        gutted to `return [ORIGINAL_EXPRESSION]`.
        """
        import tempfile
        decoy = "    return hashlib.md5(session_key.encode()).hexdigest()[:8]\n"
        with tempfile.TemporaryDirectory() as tmp:
            fake = Path(tmp) / "delivery_ledger.py"
            fake.write_text(decoy, encoding="utf-8")
            self.assertEqual(formula_lines(fake), [],
                             "a ledger computing md5 must not satisfy a sha256 pin")

    def test_prose_quoting_the_formula_does_not_satisfy_it(self):
        """The line-of-code rule is only worth having if it is enforced.

        Without this, `formula_lines` could be relaxed to a bare substring search and
        every test above would still pass — right up until the day the formula moved
        into prose and the pin kept smiling. All three prose shapes are checked
        because the first version of this rule only excluded `#`, which would have
        let a docstring through.
        """
        import tempfile
        prose = (
            f"# return {ORIGINAL_EXPRESSION}\n",
            f'"""\nComputed as {ORIGINAL_EXPRESSION}\n"""\n',
            f"    # oid = {ORIGINAL_EXPRESSION}\n",
        )
        code = (
            f"    return {ORIGINAL_EXPRESSION}\n",
            f"    obligation_id = {ORIGINAL_EXPRESSION}\n",
        )
        with tempfile.TemporaryDirectory() as tmp:
            fake = Path(tmp) / "delivery_ledger.py"
            for text in prose:
                with self.subTest(prose=text.strip()[:40]):
                    fake.write_text(text, encoding="utf-8")
                    self.assertEqual(formula_lines(fake), [])
            for text in code:
                with self.subTest(code=text.strip()[:40]):
                    fake.write_text(text, encoding="utf-8")
                    self.assertEqual(len(formula_lines(fake)), 1)


class TestLiveDatabaseAgreement(unittest.TestCase):
    """If the real store is readable, the formula must explain its own rows."""

    DB = Path(r"C:\Users\ko'i\AppData\Local\hermes\state.db")

    def test_known_row_reproduces_its_obligation_id(self):
        if not self.DB.is_file():
            self.skipTest("live state.db not present")
        import sqlite3
        con = sqlite3.connect(f"file:{self.DB.as_posix()}?mode=ro", uri=True)
        con.row_factory = sqlite3.Row
        try:
            row = con.execute(
                "SELECT session_key, platform_message_id, content FROM messages m "
                "JOIN sessions s ON s.id = m.session_id "
                "WHERE m.role = 'user' AND m.platform_message_id IS NOT NULL "
                "ORDER BY m.id LIMIT 1"
            ).fetchone()
            if row is None:
                self.skipTest("no inbound message with a platform id yet")
            reply = con.execute(
                "SELECT session_key, content, state FROM delivery_obligations "
                "WHERE session_key = ? LIMIT 1", (row["session_key"],)
            ).fetchone()
            if reply is None:
                self.skipTest("no delivery obligation yet")
            oid = history_reader.compute_obligation_id(
                reply["session_key"], row["platform_message_id"], reply["content"]
            )
            found = con.execute(
                "SELECT state FROM delivery_obligations WHERE obligation_id = ?", (oid,)
            ).fetchone()
            self.assertIsNotNone(
                found,
                "the mirrored formula did not reproduce a real obligation id — "
                "it has drifted from the ledger's",
            )
        finally:
            con.close()


if __name__ == "__main__":
    unittest.main(verbosity=2)
