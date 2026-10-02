#!/usr/bin/env python3
"""Hash the cyx assets that must survive the migration unchanged (M0/M1).

Produces `reports/baseline-hashes.json`: a per-file sha256 manifest of the
persona, memory, skill and distill sources that Hermes will *read*. M1's
acceptance criterion "人格/历史源文件哈希未被无意改写" is checked by re-running
with `--verify`, which fails loudly on any drift.

Read-only. Never writes outside reports/ unless --out says otherwise.

Usage:
    python tools/baseline_hashes.py                    # write the manifest
    python tools/baseline_hashes.py --verify           # compare against it
    python tools/baseline_hashes.py --verify --out X   # compare against X
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

# C:\Users\ko'i\.claude is a junction onto D:\Claude code\.claude, so one root
# is enough; it is written the D: way because that is where the bytes live.
CLAUDE = Path(r"D:\Claude code\.claude")
MEMORY = CLAUDE / "projects" / "D--Claude-code" / "memory"
CYX_CHAT = Path(r"D:\Claude code\cyx-chat")
CYX_PHYSIO = Path(r"D:\Claude code\cyx-physio")
AGENTS_SKILLS = Path(r"C:\Users\ko'i\.agents\skills")
HERMES_HOME = Path(r"C:\Users\ko'i\AppData\Local\hermes")

DEFAULT_OUT = CYX_CHAT / "hermes" / "reports" / "baseline-hashes.json"

# Directories that are noise for this purpose: build output, VCS, caches,
# dependency trees, and the rolling backups (which change on every distill).
SKIP_DIRS = {
    ".git", "node_modules", "__pycache__", ".obsidian", "dist", "dist2",
    ".venv", "venv", ".runtime", "build", ".gradle",
}
SKIP_FILE_PREFIXES = ("memory-index.json.bak-",)
SKIP_FILE_SUFFIXES = (".tmp", ".pid", ".lock", "-shm", "-wal")

# Asset classes -> roots. `suffixes` filters which files are hashed.
CLASSES: dict[str, dict] = {
    "persona": {
        "root": MEMORY / "我们的记忆",
        "why": "L2 resident identity/relationship cards and the memory index",
        "suffixes": (".md", ".json"),
    },
    "memory_timeline": {
        "root": MEMORY / "时间线",
        "why": "L0 raw conversation record, chapter cards, body digest",
        "suffixes": (".md",),
    },
    "memory_tech": {
        "root": MEMORY / "技术档案",
        "why": "tech-log, capability ledger",
        "suffixes": (".md",),
    },
    "memory_notes": {
        "root": MEMORY / "学习笔记",
        "why": "study notes produced by the cyx-notes skill",
        "suffixes": (".md",),
    },
    "memory_root": {
        "root": MEMORY,
        "why": "top-level memory rules and the Obsidian map (non-recursive)",
        "suffixes": (".md",),
        "recursive": False,
    },
    "cyx_skills": {
        "root": CYX_CHAT / ".claude" / "skills",
        "why": "the seven project skills being migrated",
        "suffixes": (".md", ".py", ".js", ".json"),
    },
    "global_skills": {
        "root": AGENTS_SKILLS,
        "why": "shared source that ~/.claude/skills symlinks resolve into",
        "suffixes": (".md",),
    },
    "claude_skills": {
        "root": CLAUDE / "skills",
        "why": "global skills physically stored in ~/.claude/skills",
        "suffixes": (".md", ".py", ".js", ".json", ".cjs", ".ts"),
    },
    "distill": {
        "root": CYX_CHAT / "memory",
        "why": "the memory distillation pipeline reused by the worker",
        "suffixes": (".js", ".json"),
    },
    "identity": {
        "root": CYX_CHAT / "config",
        "why": "identity.json path/port contract the migration re-points",
        "suffixes": (".json", ".js"),
    },
    "physio_core": {
        "root": CYX_PHYSIO / "core" / "src",
        "why": "band sensing, triggers, ladder, phrase library",
        "suffixes": (".js",),
    },
    "physio_android": {
        "root": CYX_PHYSIO / "android",
        "why": "the Android app that streams heart rate",
        "suffixes": (".kt", ".gradle", ".kts", ".xml"),
    },
}


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def walk(root: Path, suffixes: tuple[str, ...], recursive: bool) -> list[Path]:
    if not root.is_dir():
        return []
    pattern = "**/*" if recursive else "*"
    found = []
    for path in sorted(root.glob(pattern)):
        if not path.is_file():
            continue
        if any(part in SKIP_DIRS for part in path.parts):
            continue
        if path.suffix.lower() not in suffixes:
            continue
        if path.name.startswith(SKIP_FILE_PREFIXES):
            continue
        if path.name.endswith(SKIP_FILE_SUFFIXES):
            continue
        found.append(path)
    return found


def build_manifest() -> dict:
    classes = {}
    total_files = 0
    for name, spec in CLASSES.items():
        root: Path = spec["root"]
        files = walk(root, spec["suffixes"], spec.get("recursive", True))
        entries = []
        for path in files:
            st = path.stat()
            entries.append({
                "path": str(path),
                "rel": str(path.relative_to(root)) if root in path.parents or path.parent == root else path.name,
                "size": st.st_size,
                "mtime": datetime.fromtimestamp(st.st_mtime).isoformat(timespec="seconds"),
                "sha256": sha256(path),
            })
        total_files += len(entries)
        classes[name] = {
            "root": str(root),
            "root_exists": root.is_dir(),
            "why": spec["why"],
            "file_count": len(entries),
            "files": entries,
        }
    return {
        "schema_version": 1,
        "generated_at": datetime.now(timezone.utc).astimezone().isoformat(),
        "generated_by": "cyx-chat/hermes/tools/baseline_hashes.py",
        "note": (
            "Read-only asset manifest. `--verify` re-hashes and reports drift. "
            "A changed hash here means someone edited a source the migration "
            "promised to preserve - investigate before proceeding (spec.md M1)."
        ),
        "totals": {"classes": len(classes), "files": total_files},
        "classes": classes,
    }


def verify(manifest_path: Path) -> int:
    if not manifest_path.is_file():
        print(f"FAIL: manifest not found: {manifest_path}", file=sys.stderr)
        return 2
    old = json.loads(manifest_path.read_text(encoding="utf-8"))
    changed, missing, added = [], [], []
    for name, spec in CLASSES.items():
        prev = old["classes"].get(name)
        if prev is None:
            print(f"WARN: class {name} absent from the manifest", file=sys.stderr)
            continue
        root = Path(spec["root"])
        now = {e["path"]: e for e in (
            {"path": str(p), "sha256": sha256(p), "size": p.stat().st_size}
            for p in walk(root, spec["suffixes"], spec.get("recursive", True))
        )}
        for entry in prev["files"]:
            p = entry["path"]
            if p not in now:
                missing.append(p)
            elif now[p]["sha256"] != entry["sha256"]:
                changed.append((p, entry["size"], now[p]["size"]))
        prev_paths = {e["path"] for e in prev["files"]}
        added.extend(p for p in now if p not in prev_paths)

    if not (changed or missing):
        print(f"OK: all {old['totals']['files']} hashed files unchanged")
        if added:
            print(f"  ({len(added)} new file(s) appeared - expected for new conversation "
                  f"and distill output)")
        return 0
    for p, was, now_ in changed:
        print(f"CHANGED: {p}  {was} -> {now_} bytes", file=sys.stderr)
    for p in missing:
        print(f"MISSING: {p}", file=sys.stderr)
    print(f"\n{len(changed)} changed, {len(missing)} missing", file=sys.stderr)
    return 1


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--out", default=str(DEFAULT_OUT))
    ap.add_argument("--verify", action="store_true",
                    help="compare current state against an existing manifest")
    args = ap.parse_args()

    out = Path(args.out)
    if args.verify:
        return verify(out)

    manifest = build_manifest()
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
                   encoding="utf-8")
    print(f"wrote {out}")
    for name, spec in manifest["classes"].items():
        flag = "" if spec["root_exists"] else "  <-- ROOT MISSING"
        print(f"  {name:16s} {spec['file_count']:5d} files{flag}")
    print(f"  {'TOTAL':16s} {manifest['totals']['files']:5d} files")
    return 0


if __name__ == "__main__":
    sys.exit(main())
