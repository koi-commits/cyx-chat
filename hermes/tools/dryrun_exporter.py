#!/usr/bin/env python3
"""Dry run: export the real session store into a throwaway log (M2 check).

Reads the live state.db (read-only) and writes nowhere near the memory tree -
the log and watermark both land under a temp directory. This is the check that
the reader survives real data, which the fixture tests cannot prove.

    python tools/dryrun_exporter.py [--db PATH] [--sessions]
"""

from __future__ import annotations

import argparse
import json
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import exporter  # noqa: E402
import history_reader  # noqa: E402

DEFAULT_DB = Path(r"C:\Users\ko'i\AppData\Local\hermes\state.db")


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--db", default=str(DEFAULT_DB))
    args = ap.parse_args()
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

    db = Path(args.db)
    with tempfile.TemporaryDirectory() as tmp:
        tmp = Path(tmp)
        log, wm = tmp / "log.md", tmp / "watermark.json"

        con = history_reader.open_readonly(db)
        try:
            sessions = history_reader.all_sessions(con)
            print(f"sessions in store: {len(sessions)}")
            for s in sessions:
                print(f"  {s['id']}  source={s['source']}  profile={s['profile_name']}  "
                      f"msgs={s['message_count']}  key={s['session_key']}")
        finally:
            con.close()

        records, cursor = exporter.export_since(db, log, wm, cursor=0)
        print(f"\nfirst pass:  {len(records)} records, cursor -> {cursor}")
        print(f"  by actor:   {_tally(records, 'actor')}")
        print(f"  by origin:  {_tally(records, 'origin')}")
        print(f"  by delivery: {_tally(records, 'delivery_state')}")

        # Non-conversation rows are skipped by design (spec §7.3), so say how many
        # rather than let the drop be invisible.
        con = history_reader.open_readonly(db)
        try:
            ids = history_reader.session_ids_for(con, source="qqbot")
            rows = history_reader.iter_messages(con, session_ids=ids)
            skipped = exporter.excluded_rows(rows)
            print(f"  excluded as non-conversation: {len(skipped)}"
                  f" {sorted({r['role'] for r in skipped})}")
        finally:
            con.close()

        size_before = log.stat().st_size
        again, cursor2 = exporter.export_since(db, log, wm, cursor=0)
        size_after = log.stat().st_size
        print(f"second pass: {len(again)} records, cursor -> {cursor2}, "
              f"log grew {size_after - size_before} bytes (must be 0)")

        print("\nlog head:")
        print("\n".join(log.read_text(encoding="utf-8").splitlines()[:20]))
        print("\nwatermark:")
        print(json.dumps(json.loads(wm.read_text(encoding="utf-8")), ensure_ascii=False, indent=2))

        ok = (len(records) == len(again)) and (size_after == size_before)
        print(f"\nIDEMPOTENT: {ok}")
        return 0 if ok else 1


def _tally(records, key):
    out: dict[str, int] = {}
    for r in records:
        out[r[key]] = out.get(r[key], 0) + 1
    return out


if __name__ == "__main__":
    sys.exit(main())
