#!/usr/bin/env python3
"""Throwaway: print the state.db schema the exporter must read (M0/M2 probe)."""
import sqlite3
import sys
from pathlib import Path

DB = Path(r"C:\Users\ko'i\AppData\Local\hermes\state.db")
OUT = Path(__file__).resolve().parent.parent / "reports" / "state-schema.txt"

con = sqlite3.connect(f"file:{DB.as_posix()}?mode=ro", uri=True)
lines = []
for name, sql in con.execute(
    "select name, sql from sqlite_master where type in ('table','index') order by type desc, name"
):
    lines.append("=" * 72)
    lines.append(name)
    lines.append(sql or "(auto)")
con.close()
OUT.write_text("\n".join(lines) + "\n", encoding="utf-8")
print(f"wrote {OUT}")
print(f"{len(lines)} lines")
