#!/usr/bin/env python3
"""Collect the Hermes runtime facts that the cyx migration is pinned to (M0).

Read-only. Never prints credential values: only the *names* of the settings a
credential came from. Re-run this before any cutover work — the versions and
paths here are the boundary the migration's API conclusions hold within
(spec.md §3.1, §17).

Usage:
    python tools/collect_runtime_facts.py [--home <HERMES_HOME>] [--out <path>]
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

# The masking rule and the `.env` line pattern both live in `redact_config`, and
# are imported rather than re-spelled. This module had its own copy of the
# pattern and it had already drifted — `([A-Z0-9_]+)` here against
# `([A-Za-z0-9_]+)` there — which is the failure the shared `OK_RE` taught this
# project a day of debugging about.
from redact_config import ENV_LINE_RE, mask_opaque

DEFAULT_HOME = Path(r"C:\Users\ko'i\AppData\Local\hermes")
DEFAULT_OUT = Path(__file__).resolve().parent.parent / "reports" / "runtime-facts.json"

# Settings we look up by NAME only. The value never enters the report.
QQ_SETTING_NAMES = (
    "QQ_APP_ID",
    "QQ_CLIENT_SECRET",
    "QQ_ALLOWED_USERS",
    "QQ_ALLOW_ALL_USERS",
    "QQBOT_HOME_CHANNEL",
)
MODEL_SETTING_NAMES = ("DEEPSEEK_API_KEY",)

# Session fields that carry lzt's QQ openid: `chat_id` is the openid itself, and
# `session_key` embeds it after `agent:main:qqbot:dm:`. Both are masked rather
# than dropped — the report should still show that a binding exists and what
# shape it has, without publishing the identifier.
IDENTITY_COLUMNS = ("session_key", "chat_id")


def _mask_identity(row: dict) -> dict:
    """Replace the openid inside this row's identity fields."""
    return {
        k: (mask_opaque(v) if k in IDENTITY_COLUMNS and isinstance(v, str) else v)
        for k, v in row.items()
    }


def _read_env(env_path: Path) -> dict[str, str]:
    """Name -> raw value for an .env file's uncommented lines.

    The dict is used only to test emptiness and to count length; values are never
    serialised into the report.
    """
    values: dict[str, str] = {}
    if not env_path.is_file():
        return values
    for line in env_path.read_text(encoding="utf-8", errors="replace").splitlines():
        if line.lstrip().startswith("#"):
            continue
        m = ENV_LINE_RE.match(line)
        if m:
            values[m.group(1)] = m.group(2).strip()
    return values


def _powershell(cmd: str) -> str:
    """Run a PowerShell one-liner and return stdout (empty string on failure)."""
    try:
        out = subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-Command", cmd],
            capture_output=True,
            text=True,
            timeout=60,
        )
        return out.stdout.strip()
    except Exception:
        return ""


def _gateway_process() -> dict:
    """Find the running gateway python process and return its facts."""
    raw = _powershell(
        "Get-CimInstance Win32_Process -Filter \"Name='python.exe'\" | "
        "Where-Object { $_.CommandLine -like '*gateway run*' } | "
        "Select-Object ProcessId,ExecutablePath,CommandLine | ConvertTo-Json -Compress"
    )
    if not raw:
        return {"running": False}
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        return {"running": False}
    if isinstance(data, list):
        if not data:
            return {"running": False}
        data = data[0]
    return {
        "running": True,
        "pid": data.get("ProcessId"),
        "executable": data.get("ExecutablePath"),
        "argv": (data.get("CommandLine") or "").strip(),
    }


def _gateway_state(home: Path) -> dict:
    """Read gateway_state.json / gateway.pid if present."""
    state: dict = {}
    sp = home / "gateway_state.json"
    if sp.is_file():
        try:
            state = json.loads(sp.read_text(encoding="utf-8"))
        except Exception as exc:  # noqa: BLE001 - report, do not crash
            state = {"_read_error": str(exc)}
    pid_path = home / "gateway.pid"
    if pid_path.is_file():
        try:
            state.setdefault("pid_file", json.loads(pid_path.read_text(encoding="utf-8")))
        except Exception as exc:  # noqa: BLE001
            state.setdefault("pid_file", {"_read_error": str(exc)})
    return state


def _git_commit(path: Path) -> dict:
    if not (path / ".git").exists():
        return {"is_git": False}
    def run(args: list[str]) -> str:
        try:
            out = subprocess.run(
                ["git", "-C", str(path), *args],
                capture_output=True, text=True, timeout=30,
            )
            return out.stdout.strip()
        except Exception:
            return ""
    return {
        "is_git": True,
        "head": run(["rev-parse", "HEAD"]),
        "describe": run(["describe", "--tags", "--always"]),
        "dirty": bool(run(["status", "--porcelain"])),
    }


def _cli_version(hermes_exe: Path) -> str:
    if not hermes_exe.is_file():
        return ""
    # The CLI writes its banner in the OEM/ANSI codepage (GBK on this host), so
    # decoding as UTF-8 mangles the separator glyph. Capture bytes, try UTF-8
    # first, then fall back.
    try:
        raw = subprocess.run([str(hermes_exe), "--version"],
                             capture_output=True, timeout=120).stdout
    except Exception:
        return ""
    for codec in ("utf-8", "gbk"):
        try:
            return raw.decode(codec).strip()
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", errors="replace").strip()


def _sqlite_counts(home: Path) -> dict:
    """Read-only summary of state.db so a later run can prove the baseline moved."""
    db = home / "state.db"
    if not db.is_file():
        return {"present": False}
    import sqlite3
    try:
        con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
    except Exception as exc:  # noqa: BLE001
        return {"present": True, "_read_error": str(exc)}
    try:
        counts = {}
        for table in ("sessions", "messages", "delivery_obligations"):
            try:
                counts[table] = con.execute(f"select count(*) from {table}").fetchone()[0]
            except Exception:
                counts[table] = None
        qq = con.execute(
            "select id, session_key, chat_id, profile_name, transport_profile, "
            "message_count, started_at from sessions where source='qqbot' "
            "order by started_at desc"
        ).fetchall()
        return {
            "present": True,
            "counts": counts,
            "qqbot_sessions": [
                _mask_identity(dict(zip(
                    ["id", "session_key", "chat_id", "profile_name",
                     "transport_profile", "message_count", "started_at"],
                    row,
                )))
                for row in qq
            ],
        }
    finally:
        con.close()


def collect(home: Path) -> dict:
    env_path = home / ".env"
    env_values = _read_env(env_path)
    install_root = home / "hermes-agent"
    config_path = home / "config.yaml"

    model_block: dict = {}
    if config_path.is_file():
        text = config_path.read_text(encoding="utf-8", errors="replace")
        # Only the live (uncommented) keys of the model: block.
        in_model = False
        for line in text.splitlines():
            if re.match(r"^model:\s*$", line):
                in_model = True
                continue
            if in_model:
                if line and not line[0].isspace():
                    break
                if line.lstrip().startswith("#"):
                    continue
                m = re.match(r"^\s+(default|provider|base_url):\s*(.+?)\s*$", line)
                if m:
                    model_block[m.group(1)] = m.group(2).strip().strip('"')

    return {
        "schema_version": 1,
        "collected_at": datetime.now(timezone.utc).astimezone().isoformat(),
        "collected_by": "cyx-chat/hermes/tools/collect_runtime_facts.py",
        "note": (
            "Credential values are never recorded; only the setting NAME that "
            "supplies them. Re-run before cutover (spec.md §3.1)."
        ),
        "hermes": {
            "home": str(home),
            "home_exists": home.is_dir(),
            "install_root": str(install_root),
            "install_root_exists": install_root.is_dir(),
            "env_file": str(env_path),
            "env_file_exists": env_path.is_file(),
            "config_file": str(config_path),
            "config_file_exists": config_path.is_file(),
            "cli_version_output": _cli_version(home / "bin" / "hermes.exe"),
            "source_tree": _git_commit(Path(r"D:\Hermes")),
            "bundled_python": str(
                next((p for p in (home / "tools").glob("python-*/python.exe")), "")
            ),
            "gateway_process": _gateway_process(),
            "gateway_state": _gateway_state(home),
        },
        "model": {
            "default": model_block.get("default"),
            "provider": model_block.get("provider"),
            "base_url": model_block.get("base_url"),
            "credential_source_names": [
                n for n in MODEL_SETTING_NAMES if env_values.get(n)
            ],
        },
        "qq_platform": {
            "adapter_module": "gateway.platforms.qqbot.adapter",
            "token_endpoint": "https://bots.qq.com/app/getAppAccessToken",
            "api_base": "https://api.sgroup.qq.com",
            "config_source": str(env_path),
            "present_settings": [n for n in QQ_SETTING_NAMES if env_values.get(n)],
            "missing_settings": [n for n in QQ_SETTING_NAMES if not env_values.get(n)],
            # Lengths only - enough to notice a wrong-shaped value, not enough to leak.
            "setting_value_lengths": {
                n: len(env_values[n]) for n in QQ_SETTING_NAMES if env_values.get(n)
            },
            "allow_all_users": env_values.get("QQ_ALLOW_ALL_USERS"),
        },
        "state_db": _sqlite_counts(home),
        "other_homes_seen": [
            {"path": r"D:\HermesHome", "note": "parallel home, different model; not the running one"},
            {"path": r"D:\Hermes", "note": "source working tree for the running install"},
        ],
    }


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--home", default=str(DEFAULT_HOME))
    ap.add_argument("--out", default=str(DEFAULT_OUT))
    args = ap.parse_args()

    facts = collect(Path(args.home))
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(facts, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"wrote {out}")
    gw = facts["hermes"]["gateway_process"]
    print(f"  gateway running: {gw.get('running')} pid={gw.get('pid')}")
    print(f"  qq adapter state: {_adapter_state(facts)}")
    print(f"  model: {facts['model'].get('default')} via {facts['model'].get('provider')}")
    return 0


def _adapter_state(facts: dict) -> str | None:
    """The QQ adapter's reported state, or None if it has not reported one.

    The adapter is named `qqbot` in gateway_state.json even though the config block
    that feeds it is `platforms.qq` - so this reads the state file's own name, not
    the config's.
    """
    platforms = facts["hermes"]["gateway_state"].get("platforms") or {}
    return (platforms.get("qqbot") or {}).get("state")


if __name__ == "__main__":
    sys.exit(main())
