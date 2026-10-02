#!/usr/bin/env python3
"""Snapshot the effective configuration of both runtimes, with secrets removed (M0).

The migration needs to know what the two sides are actually configured to do -
which model, which memory root, which ports, which profile. It does not need,
and must not copy, the credentials.

So: every value whose key looks secret is replaced by `<redacted:len=N>`, and
`.env` files contribute key NAMES plus value LENGTHS only. Then the tool proves
its own work: it collects every secret value it saw from the sources and asserts
none of them appears anywhere in the rendered output. If that assertion ever
fails, the snapshot is not written.

Read-only against the sources. Writes `reports/config-snapshot.redacted.md`.

Usage:
    python tools/redact_config.py [--out PATH]
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from datetime import datetime, timezone
from pathlib import Path

CYX = Path(r"D:\Claude code\cyx-chat")
PHYSIO = Path(r"D:\Claude code\cyx-physio")
CLAUDE = Path(r"D:\Claude code\.claude")
HERMES_HOME = Path(r"C:\Users\ko'i\AppData\Local\hermes")
CC = Path(r"C:\Users\ko'i\.cc-connect")

DEFAULT_OUT = CYX / "hermes" / "reports" / "config-snapshot.redacted.md"

# A key is secret-bearing if its name contains one of these (case-insensitive).
SECRET_KEY_RE = re.compile(
    r"(secret|token|password|passwd|api[_-]?key|apikey|auth|credential|cookie|session|"
    r"sign|private|access[_-]?key|client[_-]?id)",
    re.IGNORECASE,
)
# Values that are obviously not secret even under a secret-sounding key.
SAFE_VALUE_RE = re.compile(r"^(true|false|null|none|0|1|\*|)$", re.IGNORECASE)
# A value that reads as a credential even under an innocuous key: long, opaque,
# no path punctuation, and mixed letters+digits. Catches raw openids and keys
# while leaving file paths and prose alone.
OPAQUE_VALUE_RE = re.compile(r"^[A-Za-z0-9_\-+]{20,}$")

# .env lines: KEY=VALUE. Exported: the fact collector parses .env too, and a second
# copy of this pattern is how a predicate drifts (this project has been bitten by a
# duplicated `OK_RE` whose two copies had to be kept in step by hand).
ENV_LINE_RE = re.compile(r"^\s*([A-Za-z0-9_]+)\s*=\s*(.*)$")

# A token standing alone: long enough, and no path punctuation. The lookarounds stop
# it from biting a slice out of a longer word.
OPAQUE_TOKEN_RE = re.compile(r"(?<![A-Za-z0-9_\-+])[A-Za-z0-9_\-+]{20,}(?![A-Za-z0-9_\-+])")
# toml/yaml "key = value" and "key: value"
KV_RE = re.compile(r"^(\s*)([\w.\-]+)(\s*[:=]\s*)(.+?)(\s*)$")

# Files to snapshot. `mode` decides how each is treated.
SOURCES = [
    ("Hermes - effective config", HERMES_HOME / "config.yaml", "kv"),
    ("Hermes - credentials (names only)", HERMES_HOME / ".env", "env"),
    ("Hermes - live gateway state", HERMES_HOME / "gateway_state.json", "json"),
    ("cyx-chat - cc-connect project config", CC / "config.toml", "kv"),
    ("cyx-chat - Claude Code runtime settings", CYX / ".claude" / "settings.json", "json"),
    ("cyx-chat - path/port contract", CYX / "config" / "identity.json", "json"),
    ("cyx-chat - filter port map", CYX / "proxy" / "config.json", "json"),
    ("cyx-physio - core defaults", PHYSIO / "core" / "config" / "default.json", "json"),
    ("cyx-physio - core local overrides", PHYSIO / "core" / "config" / "local.json", "json"),
]


class Secrets:
    """Collects every secret value seen, so the render can be checked against them."""

    def __init__(self) -> None:
        self.values: list[str] = []

    def note(self, value: str) -> None:
        v = value.strip().strip('"').strip("'")
        if len(v) >= 6 and not SAFE_VALUE_RE.match(v):
            self.values.append(v)

    def leaked_in(self, text: str) -> list[str]:
        return [v for v in self.values if v in text]


def _looks_opaque(raw: str) -> bool:
    """True for long opaque tokens: mixed letters and digits, no path punctuation."""
    if not OPAQUE_VALUE_RE.match(raw):
        return False
    return bool(re.search(r"[A-Za-z]", raw)) and bool(re.search(r"[0-9]", raw))


def mask_opaque(text: str) -> str:
    """Replace every standalone opaque token in `text` with `<redacted:len=N>`.

    Shape is the test, not the enclosing key's name: an openid does not call itself
    a secret, so a name-based rule lets it through. Mixed letters-and-digits is what
    separates an identifier from prose — `computer-use-windows` and
    `deepseek-v4-flash` are long but single-alphabet, so they survive.

    Exported rather than kept private, because this is not only a rendering concern.
    The fact collector quotes session keys and chat ids straight out of `state.db`,
    and those carry the same openid. Two copies of this rule would drift exactly the
    way the other duplicated predicates in this project have.

    Deliberately **not** applied to this module's own output. `_looks_opaque` already
    withholds a bare openid value, and a re-scan of the rendered snapshot found zero
    occurrences of the live one — while a blanket pass would also eat model and
    version strings like `claude-3-5-sonnet-20241022`, which are exactly what the
    snapshot exists to record. A rule that catches nothing and costs that is not
    worth running; the callers that *do* embed an openid inside a longer string
    (session keys, chat ids) call this directly.
    """
    def repl(m: re.Match[str]) -> str:
        token = m.group(0)
        if not (re.search(r"[A-Za-z]", token) and re.search(r"[0-9]", token)):
            return token
        return f"<redacted:len={len(token)}>"

    return OPAQUE_TOKEN_RE.sub(repl, text)


def _redact_value(key: str, value: str, secrets: Secrets) -> str:
    raw = value.strip()
    if SECRET_KEY_RE.search(key) or _looks_opaque(raw):
        secrets.note(raw)
        return f"<redacted:len={len(raw)}>"
    return value


def render_env(path: Path, secrets: Secrets) -> list[str]:
    """Default-deny: every .env value is withheld except bare booleans.

    An .env is a credential file by construction, so guessing which keys are
    benign is the wrong default - an openid or an allowlist is not a `secret`
    by name and would slip through a name-based rule.
    """
    out = ["| key | value |", "|---|---|"]
    rows = []
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        if line.lstrip().startswith("#"):
            continue
        m = ENV_LINE_RE.match(line)
        if not m:
            continue
        key, value = m.group(1), m.group(2).strip()
        if not value:
            rows.append((key, "(empty)"))
            continue
        if SAFE_VALUE_RE.match(value):
            # A bare true/false carries no secret and is genuinely useful here.
            rows.append((key, value))
            continue
        secrets.note(value)
        rows.append((key, f"{len(value)} chars, withheld"))
    out += [f"| `{k}` | {v} |" for k, v in rows]
    return out


def render_kv(path: Path, secrets: Secrets) -> list[str]:
    out = ["```toml"]
    for i, line in enumerate(path.read_text(encoding="utf-8", errors="replace").splitlines()):
        if not line.strip() or line.lstrip().startswith("#"):
            out.append(line)
            continue
        m = KV_RE.match(line)
        if not m:
            out.append(line)
            continue
        indent, key, sep, value, _tail = m.groups()
        # Strip a trailing inline comment before deciding, and keep it visible.
        comment = ""
        if " #" in value:
            value, comment = value.split(" #", 1)
            comment = " #" + comment
        redacted = _redact_value(key, value, secrets)
        out.append(f"{indent}{key}{sep}{redacted}{comment}")
    out.append("```")
    return out


def render_json(path: Path, secrets: Secrets) -> list[str]:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except Exception as exc:  # noqa: BLE001 - a broken file is a finding, not a crash
        return [f"_(unreadable: {exc})_"]
    safe = _json_walk(data, "", secrets)
    return ["```json", json.dumps(safe, ensure_ascii=False, indent=2), "```"]


def _json_walk(node, key: str, secrets: Secrets):
    if isinstance(node, dict):
        return {k: _json_walk(v, k, secrets) for k, v in node.items()}
    if isinstance(node, list):
        return [_json_walk(v, key, secrets) for v in node]
    if isinstance(node, str):
        return _redact_value(key, node, secrets)
    return node


def render_source(mode: str, path: Path, secrets: Secrets) -> list[str]:
    if not path.is_file():
        return [f"_(not found: `{path}`)_"]
    if mode == "env":
        return render_env(path, secrets)
    if mode == "kv":
        return render_kv(path, secrets)
    return render_json(path, secrets)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--out", default=str(DEFAULT_OUT))
    args = ap.parse_args()

    secrets = Secrets()
    sections = []
    for title, path, mode in SOURCES:
        sections.append((title, path, render_source(mode, path, secrets)))

    body = [
        "# Effective configuration snapshot (redacted) - M0",
        "",
        f"Generated {datetime.now(timezone.utc).astimezone().isoformat()} by "
        "`cyx-chat/hermes/tools/redact_config.py`.",
        "",
        "This is what the two runtimes are **actually** configured to do as of the "
        "baseline. Credential values are never reproduced: secret-looking keys show "
        "`<redacted:len=N>` and `.env` files show name + length only.",
        "",
        f"`{len(secrets.values)}` secret value(s) were seen and withheld. The generator "
        "re-scans this whole document for every one of them before writing; a hit "
        "aborts the write.",
        "",
    ]
    for title, path, rendered in sections:
        body += [f"## {title}", "", f"`{path}`", ""] + rendered + [""]

    text = "\n".join(body) + "\n"

    leaked = secrets.leaked_in(text)
    if leaked:
        print(f"REFUSING TO WRITE: {len(leaked)} secret value(s) survived redaction "
              f"(first: a {len(leaked[0])}-char value)", file=sys.stderr)
        return 1

    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(text, encoding="utf-8")
    print(f"wrote {out}")
    print(f"  {len(sections)} sources, {len(secrets.values)} secret values withheld, 0 leaked")
    return 0


if __name__ == "__main__":
    sys.exit(main())
