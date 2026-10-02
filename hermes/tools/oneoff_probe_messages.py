#!/usr/bin/env python3
"""Throwaway M2 probe: what do real message rows actually look like?

Answers the questions the exporter's design depends on:
  - which of content / api_content carries the text
  - what display_kind values occur (is there a system-notice marker?)
  - are active / compacted / observed ever not the default
  - is platform_message_id present on outbound assistant rows
"""

import json
import sqlite3
import sys
from pathlib import Path

from redact_config import mask_opaque

DB = Path(r"C:\Users\ko'i\AppData\Local\hermes\state.db")
OUT = Path(__file__).resolve().parent.parent / "reports" / "oneoff-messages-probe.txt"

# The columns whose values are lzt's openid or a live platform id. Masked, not
# dropped: the point of the dump is the *shape* of a real row, and the shape
# survives masking. Row ids, timestamps and the distributions are untouched, so
# the file is still evidence.
IDENTITY_COLUMNS = (
    "user_id", "session_key", "chat_id", "platform_message_id", "obligation_id",
)

con = sqlite3.connect(f"file:{DB.as_posix()}?mode=ro", uri=True)
con.row_factory = sqlite3.Row
lines = []


def scrub(row: dict) -> dict:
    return {
        k: (mask_opaque(v) if k in IDENTITY_COLUMNS and isinstance(v, str) else v)
        for k, v in row.items()
    }


def show(title, rows):
    lines.append(f"--- {title} ---")
    for r in rows:
        lines.append(json.dumps(scrub(dict(r)), ensure_ascii=False, default=str)[:600])
    lines.append("")


show("sessions", con.execute(
    "select id, source, user_id, session_key, chat_id, chat_type, profile_name, "
    "transport_profile, message_count, started_at, ended_at, end_reason "
    "from sessions order by started_at"
).fetchall())

show("messages (all)", con.execute(
    "select id, session_id, role, substr(coalesce(content,''),1,120) as content, "
    "substr(coalesce(api_content,''),1,60) as api_content, tool_name, "
    "display_kind, active, compacted, observed, _compressed_summary as compressed, "
    "platform_message_id, timestamp from messages order by id"
).fetchall())

try:
    show("delivery_obligations", con.execute(
        "select obligation_id, session_key, platform, chat_id, substr(content,1,80) as content, "
        "state, attempts, created_at, updated_at, last_error from delivery_obligations"
    ).fetchall())
except sqlite3.Error as exc:
    lines.append(f"delivery_obligations: {exc}")

for col in ("display_kind", "active", "compacted", "observed", "role", "finish_reason"):
    try:
        rows = con.execute(
            f"select coalesce(cast({col} as text),'<null>') as v, count(*) c "
            f"from messages group by 1 order by c desc"
        ).fetchall()
        lines.append(f"distribution {col}: " + ", ".join(f"{r['v']}×{r['c']}" for r in rows))
    except sqlite3.Error as exc:
        lines.append(f"distribution {col}: {exc}")

con.close()
OUT.write_text("\n".join(lines) + "\n", encoding="utf-8")
sys.stdout.reconfigure(encoding="utf-8", errors="replace")
print("\n".join(lines))
print(f"\nwrote {OUT}")
