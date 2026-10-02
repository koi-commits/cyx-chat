#!/usr/bin/env python3
"""Enumerate every capability the cyx runtime has today, and where it goes (M0).

The spec is explicit that this list *is* the scope of the migration: nothing is
to be assumed present, and nothing is to be quietly dropped. So every entry here
is a claim of the form "this exists, here is its hash, here is the evidence it
is actually wired in, here is what happens to it".

Read-only. Emits `reports/capability-inventory.json` and
`reports/capability-inventory.md`.

Status vocabulary (spec.md §8.1):
    inventoried    - recorded, nothing done yet
    ported         - code exists in the target layout
    verified       - smoke test has actually been run
    blocked        - an external condition stops it; `gap_reason` says which
    not-applicable - deliberately retired, nothing to port

`status` is computed: `retire` -> not-applicable, a `gap_reason` -> blocked,
otherwise inventoried. An entry may pin `status_override` once it has really
earned a better status - and the pin must be accompanied by `status_evidence`.

Usage:
    python tools/capability_inventory.py [--out-json X] [--out-md Y]
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

CYX = Path(r"D:\Claude code\cyx-chat")
PHYSIO = Path(r"D:\Claude code\cyx-physio")
MEMORY = Path(r"D:\Claude code\.claude\projects\D--Claude-code\memory")
CLAUDE = Path(r"D:\Claude code\.claude")
AGENTS = Path(r"C:\Users\ko'i\.agents\skills")
HERMES_HOME = Path(r"C:\Users\ko'i\AppData\Local\hermes")
LLBOT = Path(r"D:\LLBot")
CC = Path(r"C:\Users\ko'i\.cc-connect")

REPORTS = CYX / "hermes" / "reports"
DEFAULT_JSON = REPORTS / "capability-inventory.json"
DEFAULT_MD = REPORTS / "capability-inventory.md"

# Kinds, roughly in transport order - the migration walks them in this order.
KIND_ORDER = [
    "transport", "identity", "credential", "persona", "memory", "memory-growth",
    "skill", "mcp", "output", "sensing", "care", "tooling",
]

# ---------------------------------------------------------------------------
# The inventory.
#
# `source` is either a concrete path or a glob; `hash` is computed from it so a
# later run can tell whether the thing being inventoried moved under our feet.
# ---------------------------------------------------------------------------

ENTRIES: list[dict] = [
    # ---- transport: the old pipeline, all of it scheduled for retirement ----
    {
        "id": "llbot-bridge",
        "kind": "transport",
        "title": "LLBot qq-protocol bridge (OneBot-11 over WebSocket)",
        "source_path": r"D:\LLBot\bin\llbot\llbot.js",
        "scope": "runtime",
        "dependencies": [],
        "credential_refs": ["llbot auth_token.txt", "llbot qq-session-3981196346.json"],
        "current_usage_evidence": "CLAUDE.md start.bat table row 'cyx-llbot'; ports 3001/3080 in config/identity.json",
        "migration_action": "retire",
        "target": "-",
        "smoke_test": "n/a (retired): confirm :3001 is not listening and no llbot.js process remains",
    },
    {
        "id": "filter-gate",
        "kind": "transport",
        "title": "filter.js outbound gate - machine-text filter, CQ<->OneBot transcode, sticker injection",
        "source_path": CYX / "proxy" / "filter.js",
        "scope": "runtime",
        "dependencies": ["llbot-bridge"],
        "credential_refs": [],
        "current_usage_evidence": "CLAUDE.md filter rules table; :3002/:3003 in config/identity.json; cc-connect ws_url points at :3002",
        "migration_action": "port",
        "target": "cyx-runtime plugin: format conversation for QQ official API; machine-text gate moves to an outbound transform",
        "smoke_test": "feed the fixture corpus through the ported gate; 6 machine-text samples must be dropped, 5 conversational samples must pass",
    },
    {
        "id": "cc-connect",
        "kind": "transport",
        "title": "cc-connect - bridges the QQ WebSocket to a Claude Code process per project",
        "source_path": CC / "config.toml",
        "scope": "runtime",
        "dependencies": ["filter-gate"],
        "credential_refs": [],
        "current_usage_evidence": "config.toml [[projects]] name='cyx-chat', agent type 'claudecode', platform 'qq' -> ws://127.0.0.1:3002",
        "migration_action": "retire",
        "target": "-",
        "smoke_test": "n/a (retired): confirm no cc-connect.exe process remains",
    },
    {
        "id": "watch-supervisor",
        "kind": "transport",
        "title": "watch.js - log tailer, conversation recorder, health monitor, distill trigger, LLBot restarter",
        "source_path": CYX / "memory" / "watch.js",
        "scope": "runtime",
        "dependencies": ["llbot-bridge", "distill-pipeline"],
        "credential_refs": [],
        "current_usage_evidence": "start.bat row 'cyx-watch'; 16 sibling watch-*.test.js guardians in memory/",
        "migration_action": "port",
        "target": "split: conversation recording -> history_reader.py/export_since; health+restart -> Hermes gateway supervision; distill triggering -> memory worker",
        "smoke_test": "replay a captured LLBot log tail; the exporter must append exactly the new turns and advance the watermark",
    },
    {
        "id": "sticker-collector",
        "kind": "transport",
        "title": "sticker-collector.js - harvests lzt's stickers from LLBot logs into the local library",
        "source_path": CYX / "memory" / "sticker-collector.js",
        "scope": "runtime",
        "dependencies": ["llbot-bridge"],
        "credential_refs": [],
        "current_usage_evidence": "start.bat row 'cyx-sticker'; stickers/from-lzt/ holds 3 collected files",
        "migration_action": "port",
        "target": "cyx-runtime observation: inbound message attachments contain the sticker directly on the official API",
        "smoke_test": "feed a fixture inbound message with an image attachment; one library row must be appended",
    },

    # ---- identity -----------------------------------------------------------
    {
        "id": "identity-contract",
        "kind": "identity",
        "title": "config/identity.json + identity.js - single source for memory dir and ports",
        "source_path": CYX / "config" / "identity.json",
        "scope": "persistent",
        "dependencies": [],
        "credential_refs": [],
        "current_usage_evidence": "required by memory/distill/constants.js and memory/distill/api.js",
        "migration_action": "replace",
        "target": "hermes/config.example.yaml + cyx-runtime paths module; memory dir stays, ports go",
        "smoke_test": "import the paths module; memoryDir must resolve to the existing memory tree",
    },
    {
        "id": "lzt-binding",
        "kind": "identity",
        "title": "Binding from person 'lzt' to the QQ openid the bot actually sees",
        "source_path": None,
        "scope": "persistent",
        "dependencies": [],
        "credential_refs": [],
        "current_usage_evidence": "runtime-facts.json: sessions.session_key = 'agent:main:qqbot:dm:<32 uppercase hex chars>' - the openid is 32 hex chars, not a QQ number (the value itself is withheld; it identifies lzt)",
        "migration_action": "port",
        "target": "hermes/config.yaml binding record {person_id, platform, bot_app_ref, openid, verified_at}",
        "smoke_test": "resolve the configured openid against the stored binding; mismatch must fail loudly rather than address a stranger",
        "gap_reason": "The openid in state.db comes from a session started 2026-10-01 before any cyx work; it has not been confirmed to be lzt. Confirming it requires the bot to be online and lzt to send a message - an external condition.",
    },

    # ---- credentials (names only, never values) ----------------------------
    {
        "id": "cred-qqbot",
        "kind": "credential",
        "title": "QQ official bot app id + client secret",
        "source_path": HERMES_HOME / ".env",
        "scope": "persistent",
        "dependencies": [],
        "credential_refs": ["QQ_APP_ID", "QQ_CLIENT_SECRET", "QQ_ALLOWED_USERS", "QQ_ALLOW_ALL_USERS", "QQBOT_HOME_CHANNEL"],
        "current_usage_evidence": "runtime-facts.json qq_platform.present_settings lists all five; allow_all_users is false",
        "migration_action": "reuse",
        "target": "unchanged - already in the Hermes home",
        "smoke_test": "GET the token endpoint with these credentials; expect HTTP 200 and a non-empty access_token",
    },
    {
        "id": "cred-deepseek",
        "kind": "credential",
        "title": "deepseek API key used by the bot model, distill and the physio generator",
        "source_path": HERMES_HOME / ".env",
        "scope": "persistent",
        "dependencies": [],
        "credential_refs": ["DEEPSEEK_API_KEY"],
        "current_usage_evidence": "runtime-facts.json model.credential_source_names",
        "migration_action": "reuse",
        "target": "unchanged; distill's separate key read from ~/.claude/settings.json is what goes away",
        "smoke_test": "a one-token completion must return 200",
    },
    {
        "id": "cred-llbot",
        "kind": "credential",
        "title": "LLBot auth_token and the qq-session file (the only scan-free login credential)",
        "source_path": LLBOT / "bin" / "llbot" / "data",
        "scope": "persistent",
        "dependencies": ["llbot-bridge"],
        "credential_refs": ["auth_token.txt", "qq-session-3981196346.json"],
        "current_usage_evidence": "CLAUDE.md troubleshooting: session file is the sole scan-free credential; watch.js must never rename it",
        "migration_action": "retire",
        "target": "- (must NOT be deleted: keep as the rollback path, untouched, until M5 observation passes)",
        "smoke_test": "n/a (retired): files must still exist byte-identical after cutover",
    },
    {
        "id": "cred-dashscope",
        "kind": "credential",
        "title": "DashScope key for qwen3-asr-flash transcription and Qwen-VL sticker/photo description",
        "source_path": CYX / "proxy" / "secrets.json",
        "scope": "persistent",
        "dependencies": ["skill-video", "skill-notes"],
        "credential_refs": ["dashscope key (see secrets.json)"],
        "current_usage_evidence": "CLAUDE.md capability table rows cyx-video / cyx-notes name qwen3-asr-flash; skills reference tools/transcribe.py",
        "migration_action": "port",
        "target": "hermes .env, injected into the ported skills' environment",
        "smoke_test": "transcribe a 3-second fixture wav; expect non-empty text",
    },

    # ---- persona (read-only inputs; must survive byte-identical) -----------
    {
        "id": "persona-now",
        "kind": "persona",
        "title": "memory-now.md - 'who I am right now': identity anchor, relationship state, 7-day hot facts",
        "source_path": MEMORY / "我们的记忆" / "memory-now.md",
        "scope": "persistent",
        "dependencies": ["distill-pipeline"],
        "credential_refs": [],
        "current_usage_evidence": "CLAUDE.md 记忆文件 table marks it L2 常驻, rebuilt by every distill",
        "migration_action": "port",
        "target": "load_context(session, revision) - resident section",
        "smoke_test": "load_context must return a string containing the identity anchor line",
    },
    {
        "id": "persona-card",
        "kind": "persona",
        "title": "cyx-persona.md - the character card proper",
        "source_path": MEMORY / "我们的记忆" / "cyx-persona.md",
        "scope": "persistent",
        "dependencies": [],
        "credential_refs": [],
        "current_usage_evidence": "CLAUDE.md 记忆文件 table L2 常驻; MEMORY.md index line 1",
        "migration_action": "port",
        "target": "resident section of load_context; also the human-editable SOUL input",
        "smoke_test": "load_context output must contain an exact substring drawn from the card",
    },
    {
        "id": "persona-environment",
        "kind": "persona",
        "title": "cyx-environment.md - time/place rules (real date, Jiangke repeat-year schedule)",
        "source_path": MEMORY / "我们的记忆" / "cyx-environment.md",
        "scope": "persistent",
        "dependencies": [],
        "credential_refs": [],
        "current_usage_evidence": "CLAUDE.md 记忆文件 table L2 常驻; cross-referenced by skill cyx-qq",
        "migration_action": "port",
        "target": "resident section of load_context",
        "smoke_test": "load_context output must contain the environment heading",
    },
    {
        "id": "persona-lzt",
        "kind": "persona",
        "title": "lzt-persona.md - deep profile of the person on the other end",
        "source_path": MEMORY / "我们的记忆" / "lzt-persona.md",
        "scope": "persistent",
        "dependencies": [],
        "credential_refs": [],
        "current_usage_evidence": "CLAUDE.md 记忆文件 table L2 常驻; MEMORY.md index line 2",
        "migration_action": "port",
        "target": "resident section of load_context",
        "smoke_test": "load_context output must contain the lzt persona heading",
    },
    {
        "id": "persona-lang-habits",
        "kind": "persona",
        "title": "lzt-language-habits.md - how lzt actually talks, so replies match",
        "source_path": MEMORY / "我们的记忆" / "lzt-language-habits.md",
        "scope": "persistent",
        "dependencies": ["distill-pipeline"],
        "credential_refs": [],
        "current_usage_evidence": "CLAUDE.md 记忆文件 table L2 常驻; distill writes it (step 2.7)",
        "migration_action": "port",
        "target": "resident section of load_context",
        "smoke_test": "load_context output must contain the language-habits heading",
    },
    {
        "id": "persona-supplements",
        "kind": "persona",
        "title": "cyx-persona-supplements.md - append-only log of long-term character changes",
        "source_path": MEMORY / "我们的记忆" / "cyx-persona-supplements.md",
        "scope": "persistent",
        "dependencies": ["distill-pipeline"],
        "credential_refs": [],
        "current_usage_evidence": "CLAUDE.md 记忆文件 table L1 按需; distill step 1 writes it",
        "migration_action": "port",
        "target": "search_memory scope='supplements'",
        "smoke_test": "search_memory for a term known to be in the file returns it with a path citation",
    },
    {
        "id": "persona-immutability-rule",
        "kind": "persona",
        "title": "persona-card-immutability.md - who may edit the character card, and the one hard line",
        "source_path": MEMORY / "persona-card-immutability.md",
        "scope": "persistent",
        "dependencies": [],
        "credential_refs": [],
        "current_usage_evidence": "MEMORY.md index line 5",
        "migration_action": "port",
        "target": "hermes README policy note; the rule itself stays in the memory tree",
        "smoke_test": "documented review: the rule text is quoted verbatim in hermes/README.md",
    },

    # ---- memory (L0/L1) ----------------------------------------------------
    {
        "id": "memory-conversation-log",
        "kind": "memory",
        "title": "时间线/cyx-conversation-log.md - the L0 raw record; the only ground truth",
        "source_path": MEMORY / "时间线" / "cyx-conversation-log.md",
        "scope": "persistent",
        "dependencies": ["watch-supervisor"],
        "credential_refs": [],
        "current_usage_evidence": "CLAUDE.md 五流写入: watch.js appends, nothing else may; '绝不截断真相'",
        "migration_action": "port",
        "target": "history_reader.py appends native turns here in the same format; distill reads it unchanged",
        "smoke_test": "append a fixture turn; byte-diff shows exactly one appended block and no rewrite of prior bytes",
    },
    {
        "id": "memory-index",
        "kind": "memory",
        "title": "memory-index.json - the sole commit point and the only file needing backup",
        "source_path": MEMORY / "我们的记忆" / "memory-index.json",
        "scope": "persistent",
        "dependencies": ["distill-pipeline"],
        "credential_refs": [],
        "current_usage_evidence": "CLAUDE.md 五流写入 & 提交点 section",
        "migration_action": "reuse",
        "target": "unchanged - the worker writes it through the same atomic writer",
        "smoke_test": "run the worker in --dry mode; index.json mtime and hash must be unchanged",
    },
    {
        "id": "memory-index-md",
        "kind": "memory",
        "title": "memory-index.md - human-readable derived view of the index",
        "source_path": MEMORY / "我们的记忆" / "memory-index.md",
        "scope": "persistent",
        "dependencies": ["memory-index"],
        "credential_refs": [],
        "current_usage_evidence": "CLAUDE.md: pure derivation, regenerating restores it",
        "migration_action": "reuse",
        "target": "unchanged",
        "smoke_test": "regenerate from index.json; output must be byte-identical",
    },
    {
        "id": "tech-log",
        "kind": "memory",
        "title": "技术档案/tech-log.md - technical work ledger, deliberately separate from the emotional memory",
        "source_path": MEMORY / "技术档案" / "tech-log.md",
        "scope": "persistent",
        "dependencies": ["distill-pipeline"],
        "credential_refs": [],
        "current_usage_evidence": "CLAUDE.md tech-log section: written by distill step 2.5, quick-reference table rebuilt each write",
        "migration_action": "port",
        "target": "worker step 2.5, path injected from config rather than hardcoded",
        "smoke_test": "worker --dry on a fixture technical exchange proposes exactly one tech-log row",
    },
    {
        "id": "memory-learning-notes",
        "kind": "memory",
        "title": "学习笔记/ - structured study notes written by the cyx-notes skill",
        "source_path": MEMORY / "学习笔记",
        "scope": "persistent",
        "dependencies": ["skill-notes"],
        "credential_refs": [],
        "current_usage_evidence": "baseline-hashes.json class memory_notes; CLAUDE.md capability table row cyx-notes",
        "migration_action": "port",
        "target": "unchanged location; the ported skill must keep writing there",
        "smoke_test": "run the ported skill against a 10-second fixture video; one note file appears under the memory tree",
    },
    {
        "id": "memory-chapter-cards",
        "kind": "memory",
        "title": "时间线 chapter cards - periodic narrative summaries of a stretch of conversation",
        "source_path": MEMORY / "时间线",
        "scope": "persistent",
        "dependencies": ["distill-pipeline"],
        "credential_refs": [],
        "current_usage_evidence": "CLAUDE.md 章节体检: distill step 6.5 every 7 days",
        "migration_action": "port",
        "target": "worker step 6.5",
        "smoke_test": "force the 7-day gate; a proposal file is produced, unchanged cards are not rewritten",
    },

    # ---- memory growth -----------------------------------------------------
    {
        "id": "distill-pipeline",
        "kind": "memory-growth",
        "title": "distill.js + memory/distill/* - classify, dedupe, saga, lifecycle, merge, atomic write",
        "source_path": CYX / "memory" / "distill.js",
        "scope": "persistent",
        "dependencies": ["memory-conversation-log"],
        "credential_refs": ["ANTHROPIC_BASE_URL/ANTHROPIC_AUTH_TOKEN via ~/.claude/settings.json", "DEEPSEEK_API_KEY"],
        "current_usage_evidence": "CLAUDE.md 架构 diagram; 8 sibling distill-*.test.js guardians",
        "migration_action": "port",
        "target": "memory-worker.js; the two Claude-Code couplings (constants.js checkpoint path, api.js settings.json) must be broken",
        "smoke_test": "run the worker with --fixture; no real memory file may change",
    },
    {
        "id": "distill-coupling-checkpoint",
        "kind": "memory-growth",
        "title": "distill/constants.js - CHECKPOINT path hardcoded to the watch.js checkpoint file",
        "source_path": CYX / "memory" / "distill" / "constants.js",
        "scope": "runtime",
        "dependencies": ["distill-pipeline", "watch-supervisor"],
        "credential_refs": [],
        "current_usage_evidence": "constants.js lines 14-16: CHECKPOINT = logs/watch-checkpoint.json",
        "migration_action": "replace",
        "target": "hermes-side watermark file, injected; distill must not know where the checkpoint lives",
        "smoke_test": "static assert: no source file under the worker's tree contains the literal 'watch-checkpoint'",
    },
    {
        "id": "distill-coupling-api",
        "kind": "memory-growth",
        "title": "distill/api.js - reads Claude Code's settings.json for base URL and auth token",
        "source_path": CYX / "memory" / "distill" / "api.js",
        "scope": "runtime",
        "dependencies": ["distill-pipeline"],
        "credential_refs": ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN"],
        "current_usage_evidence": "api.js lines 25-32 read paths.claudeSettings",
        "migration_action": "replace",
        "target": "endpoint + key from env (DEEPSEEK_API_KEY), no Claude Code file read",
        "smoke_test": "static assert: no 'claudeSettings' reference under the worker's tree; a live call succeeds with env-only config",
    },
    {
        "id": "atomic-write",
        "kind": "memory-growth",
        "title": "atomic-write.js - tmp->rename with backoff retry on EPERM/EBUSY/EACCES/EEXIST",
        "source_path": CYX / "memory" / "atomic-write.js",
        "scope": "runtime",
        "dependencies": [],
        "credential_refs": [],
        "current_usage_evidence": "CLAUDE.md pitfall: second rename on the same file always fails on Windows; every write site routed through this",
        "migration_action": "port",
        "target": "shared by the worker and the exporter",
        "smoke_test": "write the same path twice in one process; both succeed",
    },
    {
        "id": "index-backup",
        "kind": "memory-growth",
        "title": "index-backup.js - rolling .bak-1..5 of the sole commit point, with corruption recovery",
        "source_path": CYX / "memory" / "index-backup.js",
        "scope": "runtime",
        "dependencies": ["memory-index"],
        "credential_refs": [],
        "current_usage_evidence": "CLAUDE.md 五流写入: index.json 是唯一需备份的真相源",
        "migration_action": "port",
        "target": "worker pre-commit step",
        "smoke_test": "corrupt index.json; the next worker run must recover from .bak-1 and report it",
    },
    {
        "id": "roll-log",
        "kind": "memory-growth",
        "title": "roll-log.js - caps the resident read window by rolling the tail",
        "source_path": CYX / "memory" / "roll-log.js",
        "scope": "runtime",
        "dependencies": ["memory-conversation-log"],
        "credential_refs": [],
        "current_usage_evidence": "CLAUDE.md L2 常驻含对话日志末尾200行; roll-log is the mechanism",
        "migration_action": "port",
        "target": "load_context windowing",
        "smoke_test": "load_context output length stays bounded as the log grows past the cap",
    },

    # ---- skills ------------------------------------------------------------
    {
        "id": "skill-qq",
        "kind": "skill",
        "title": "cyx-qq - the character's own rules: chat conduct, memory loading order, heavy-tool triggers, red lines",
        "source_path": CYX / ".claude" / "skills" / "cyx-qq",
        "scope": "session",
        "dependencies": ["persona-card"],
        "credential_refs": [],
        "current_usage_evidence": ".claude/settings.json permissions.allow lists Skill(cyx-qq); CLAUDE.md says load it on startup",
        "migration_action": "port",
        "target": "hermes/skills/cyx-qq/SKILL.md",
        "smoke_test": "the skill index lists cyx-qq with a description under the 1024-char limit",
    },
    {
        "id": "skill-web",
        "kind": "skill",
        "title": "cyx-web - web search and page reading",
        "source_path": CYX / ".claude" / "skills" / "cyx-web",
        "scope": "session",
        "dependencies": [],
        "credential_refs": [],
        "current_usage_evidence": ".claude/settings.json permissions.allow lists Skill(cyx-web)",
        "migration_action": "port",
        "target": "hermes/skills/cyx-web/SKILL.md + tool mapping to Hermes web tools",
        "smoke_test": "one search against a stable query returns at least one result",
    },
    {
        "id": "skill-video",
        "kind": "skill",
        "title": "cyx-video - yt-dlp download, ffmpeg audio extraction, DashScope transcription",
        "source_path": CYX / ".claude" / "skills" / "cyx-video",
        "scope": "session",
        "dependencies": ["cred-dashscope"],
        "credential_refs": [],
        "current_usage_evidence": ".claude/settings.json permissions.allow lists Skill(cyx-video)",
        "migration_action": "port",
        "target": "hermes/skills/cyx-video/SKILL.md; binaries stay on D:",
        "smoke_test": "yt-dlp --version and ffmpeg -version resolve from the ported skill's documented paths",
    },
    {
        "id": "skill-browser",
        "kind": "skill",
        "title": "cyx-browser - OpenCLI browser driving under a dedicated profile",
        "source_path": CYX / ".claude" / "skills" / "cyx-browser",
        "scope": "session",
        "dependencies": [],
        "credential_refs": ["opencli profile s964md47"],
        "current_usage_evidence": ".claude/settings.json permissions.allow lists Skill(cyx-browser)",
        "migration_action": "port",
        "target": "hermes/skills/cyx-browser/SKILL.md",
        "smoke_test": "opencli reports the profile; a page title read succeeds with Chrome visible",
    },
    {
        "id": "skill-docs",
        "kind": "skill",
        "title": "cyx-docs - docx/xlsx/pptx/pdf generation",
        "source_path": CYX / ".claude" / "skills" / "cyx-docs",
        "scope": "session",
        "dependencies": [],
        "credential_refs": [],
        "current_usage_evidence": ".claude/settings.json permissions.allow lists Skill(cyx-docs); libs under D:/tools/py-docs",
        "migration_action": "port",
        "target": "hermes/skills/cyx-docs/SKILL.md",
        "smoke_test": "import docx, openpyxl, pptx, reportlab from the documented interpreter",
    },
    {
        "id": "skill-notes",
        "kind": "skill",
        "title": "cyx-notes - video -> transcript -> structured study note in the Obsidian memory tree",
        "source_path": CYX / ".claude" / "skills" / "cyx-notes",
        "scope": "session",
        "dependencies": ["cred-dashscope", "memory-learning-notes"],
        "credential_refs": [],
        "current_usage_evidence": "CLAUDE.md capability table row cyx-notes; skill body names tools/transcribe.py",
        "migration_action": "port",
        "target": "hermes/skills/cyx-notes/SKILL.md",
        "smoke_test": "the documented note output path resolves inside the memory tree, not D:/学习笔记 (retired)",
    },
    {
        "id": "skill-physio",
        "kind": "skill",
        "title": "cyx-physio - how the character reads and reacts to the band snapshot",
        "source_path": CYX / ".claude" / "skills" / "cyx-physio",
        "scope": "session",
        "dependencies": ["sensing-core"],
        "credential_refs": [],
        "current_usage_evidence": ".claude/settings.json permissions.allow lists Skill(cyx-physio)",
        "migration_action": "port",
        "target": "hermes/skills/cyx-physio/SKILL.md",
        "smoke_test": "the skill points at Hermes-hosted endpoints, not the retired :8090",
    },
    {
        "id": "skills-global-effective",
        "kind": "skill",
        "title": "The effective global skill set (~/.claude/skills, 53 entries; 39 symlinked into ~/.agents/skills)",
        "source_path": CLAUDE / "skills",
        "scope": "session",
        "dependencies": [],
        "credential_refs": [],
        "current_usage_evidence": "baseline-hashes.json class claude_skills (221 files) and global_skills (196 files)",
        "migration_action": "port",
        "target": "hermes config skills.external_dirs pointing at the existing directories - reference, do not copy",
        "smoke_test": "hermes lists the external skills; a spot-check skill resolves from the external dir",
        "gap_reason": "Hermes loads project skills only when the root is in skills.trusted_project_dirs, and create never lands in external_dirs. Which of the 53 are actually wanted in the cyx profile is a design decision that has not been made.",
    },

    # ---- mcp ----------------------------------------------------------------
    {
        "id": "mcp-computer-use-windows",
        "kind": "mcp",
        "title": "computer-use-windows - desktop screenshot/click/type MCP server",
        "source_path": Path(r"D:\tools\windows-computer-use-skill\dist\cli.js"),
        "scope": "runtime",
        "dependencies": [],
        "credential_refs": [],
        "current_usage_evidence": "~/.claude.json mcpServers['computer-use-windows'] with argv cmd /c node .../dist/cli.js",
        "migration_action": "port",
        "target": "hermes config.yaml mcp_servers.computer-use-windows (command/args/env are a near-direct translation)",
        "smoke_test": "hermes connects the server and lists its 24 tools",
        "gap_reason": "Whether cyx should hold desktop-control capability at all is a user decision (red line: system-level destruction). Not defaulted on.",
    },

    # ---- output / media ----------------------------------------------------
    {
        "id": "sticker-library",
        "kind": "output",
        "title": "stickers/ - 48 favourites, 3 collected from lzt, plus sticker-library.json metadata and Qwen-VL descriptions",
        "source_path": CYX / "stickers",
        "scope": "persistent",
        "dependencies": ["sticker-collector"],
        "credential_refs": [],
        "current_usage_evidence": "CLAUDE.md 贴纸系统 section; directory counts 48 / 3",
        "migration_action": "port",
        "target": "unchanged files; the outbound sticker marker is re-expressed as a QQ official-API media segment",
        "smoke_test": "render one favourite sticker through the new outbound path and confirm the bytes match the source png",
    },
    {
        "id": "face-map",
        "kind": "output",
        "title": "proxy/face-map.json + skills/cyx-qq/references/qq-expressions.md - unicode emoji <-> QQ face ids",
        "source_path": CYX / "proxy" / "face-map.json",
        "scope": "persistent",
        "dependencies": [],
        "credential_refs": [],
        "current_usage_evidence": "CLAUDE.md filter rules row 'Unicode emoji ... 38条映射'",
        "migration_action": "replace",
        "target": "QQ official API uses its own face id space; the map must be re-derived, not copied",
        "smoke_test": "each mapped id in the new table is accepted by the platform (send one of each in a test channel)",
        "gap_reason": "The official bot API's face id space differs from OneBot's. Re-deriving it requires live sends - an external condition.",
    },
    {
        "id": "sanitize-module",
        "kind": "output",
        "title": "proxy/sanitize.js - the machine-text gate (error bodies, English narration, NO_REPLY sentinel)",
        "source_path": CYX / "proxy" / "sanitize.js",
        "scope": "runtime",
        "dependencies": ["filter-gate"],
        "credential_refs": [],
        "current_usage_evidence": "CLAUDE.md pitfall: 7 x 'API Error: 402' reached lzt on 2026-09-19; guards sanitize.test.js (27 cases) + e2e segments 9h-9k",
        "migration_action": "port",
        "target": "cyx-runtime outbound transform_llm_output hook",
        "smoke_test": "27 unit cases + the 6 machine-text / 5 conversational e2e fixture pairs all behave",
    },

    # ---- sensing / care ----------------------------------------------------
    {
        "id": "sensing-core",
        "kind": "sensing",
        "title": "cyx-physio core - WS :15801 receiver, SQLite history, snapshot, HTTP :8090",
        "source_path": PHYSIO / "core" / "src" / "index.js",
        "scope": "runtime",
        "dependencies": [],
        "credential_refs": [],
        "current_usage_evidence": "cyx-physio start.bat; physio-now.json last written 2026-09-29 22:22",
        "migration_action": "port",
        "target": "unchanged service; the cyx side reads it through a per-turn snapshot instead of an L2 file",
        "smoke_test": "GET /health returns ok and /now returns a snapshot with a freshness field",
    },
    {
        "id": "sensing-android",
        "kind": "sensing",
        "title": "Native Android app (com.cyx.physio) - foreground service streaming BLE 0x2A37",
        "source_path": PHYSIO / "android",
        "scope": "runtime",
        "dependencies": ["sensing-core"],
        "credential_refs": ["Tailscale device key"],
        "current_usage_evidence": "CLAUDE.md 切片 14: replaces the PC BLE bridge; WS :15801",
        "migration_action": "reuse",
        "target": "unchanged; it only ever talked to core",
        "smoke_test": "the app's status light goes green and core logs a frame within 60s with the band worn",
        "gap_reason": "Requires the phone, the band worn, and Tailscale up - physical conditions not available to the implementer.",
    },
    {
        "id": "sensing-forwarder",
        "kind": "sensing",
        "title": "physio_forwarder.py - cloud polling sidecar for activity/sleep/steps (--no-hr)",
        "source_path": PHYSIO / "core" / "forwarder" / "physio_forwarder.py",
        "scope": "runtime",
        "dependencies": ["sensing-core"],
        "credential_refs": ["Mi Fitness session_state.json"],
        "current_usage_evidence": "CLAUDE.md 数据源 ②; start.bat starts it with --no-hr",
        "migration_action": "reuse",
        "target": "unchanged",
        "smoke_test": "one poll cycle lands an activity row in physio.db",
        "gap_reason": "Holds a live Xiaomi account session; re-authenticating is an external condition.",
    },
    {
        "id": "trigger-engine",
        "kind": "care",
        "title": "trigger-engine.js + 5 triggers (deepnight, sedentary, workout, safety, deviceDown)",
        "source_path": PHYSIO / "core" / "src" / "trigger-engine.js",
        "scope": "runtime",
        "dependencies": ["sensing-core"],
        "credential_refs": [],
        "current_usage_evidence": "CLAUDE.md 触发引擎 section; priority arbitration table; five POST /trigger/<id>/enable debug endpoints",
        "migration_action": "port",
        "target": "unchanged engine; care events are re-delivered through submit_care instead of the inject socket",
        "smoke_test": "POST /trigger/safety/force produces exactly one care event with priority 400",
    },
    {
        "id": "care-ladder",
        "kind": "care",
        "title": "ladder.js - the output fallback ladder (gate -> realtime -> phrase library -> floor)",
        "source_path": PHYSIO / "core" / "src" / "ladder.js",
        "scope": "runtime",
        "dependencies": ["trigger-engine", "phrase-library"],
        "credential_refs": [],
        "current_usage_evidence": "CLAUDE.md 出站 section: engine -> ladder.deliver -> outbound.jsonl",
        "migration_action": "replace",
        "target": "care.py submit_care + a real receipt; the false 'delivered' receipt at ladder.js:60-61 must not survive",
        "smoke_test": "with the outlet down, a care event must reach state 'failed' or 'unknown' - never 'accepted'",
    },
    {
        "id": "phrase-library",
        "kind": "care",
        "title": "phrase-library.js + data/phrase-library.json - pre-written care lines so care survives a cold model",
        "source_path": PHYSIO / "core" / "src" / "phrase-library.js",
        "scope": "persistent",
        "dependencies": [],
        "credential_refs": [],
        "current_usage_evidence": "CLAUDE.md 兜底梯子 stage 3; core/data/phrase-library.json exists",
        "migration_action": "reuse",
        "target": "unchanged; consumed by care.py's fallback stage",
        "smoke_test": "pick a line for scene=deepnight; a non-empty string comes back with a stable selection key",
    },
    {
        "id": "care-inject-client",
        "kind": "care",
        "title": "inject-client.js + generator.js - posts care text into filter.js :3003 for delivery as cyx",
        "source_path": PHYSIO / "core" / "src" / "inject-client.js",
        "scope": "runtime",
        "dependencies": ["filter-gate", "trigger-engine"],
        "credential_refs": [],
        "current_usage_evidence": "CLAUDE.md: grace 的真实来源是 filter.js 检测'马上睡'; /inject/health ccAlive probe",
        "migration_action": "replace",
        "target": "Hermes inject_message behind allow_gateway_injection, wrapped by care.py with a durable care_event_id",
        "smoke_test": "an injected care line arrives as a cyx turn, and get_care_status(event_id) reflects the real outcome",
    },
    {
        "id": "outbound-ledger",
        "kind": "care",
        "title": "core/data/outbound.jsonl - local record of every care delivery attempt",
        "source_path": PHYSIO / "core" / "data" / "outbound.jsonl",
        "scope": "persistent",
        "dependencies": ["care-ladder"],
        "credential_refs": [],
        "current_usage_evidence": "CLAUDE.md 出站: engine -> ladder.deliver -> outbound.jsonl",
        "migration_action": "replace",
        "target": "care.py's own outbox + the Hermes delivery ledger for the cross-check",
        "smoke_test": "after a care cycle, both the local outbox and the ledger row agree on the outcome",
    },

    # ---- tooling / operational --------------------------------------------
    {
        "id": "start-stop-scripts",
        "kind": "tooling",
        "title": "start.bat / stop.bat / status.js / desktop shortcuts - the operator surface",
        "source_path": CYX / "start.bat",
        "scope": "runtime",
        "dependencies": ["llbot-bridge", "filter-gate", "watch-supervisor"],
        "credential_refs": [],
        "current_usage_evidence": "CLAUDE.md 启停 table; desktop shortcuts cyx-start.lnk / cyx-stop.lnk",
        "migration_action": "replace",
        "target": "a Hermes-profile start/stop pair; the old pair stays as the rollback path until M5 completes",
        "smoke_test": "stop then start leaves exactly one gateway process and the profile marked served",
    },

    # ---- the Claude Code plugin / hook / agent surface (spec §8.1) ---------
    #
    # §8.1 names these explicitly - "marketplace plugin contents (skills, scripts,
    # MCP, hooks), settings hooks, slash commands, custom agents" - and none of
    # them is visible from the project tree. A plugin's skills live in a cache
    # under ~/.claude, its hook registration lives in a JSON file, and an agent is
    # one markdown file in a directory nobody opens. Every row below exists so the
    # absence of a capability is a recorded fact rather than an assumption.
    {
        "id": "plugin-document-skills",
        "kind": "skill",
        "title": "document-skills plugin - the only plugin enabled in this workspace (19 skills)",
        "source_path": (CLAUDE / "plugins" / "cache" / "anthropic-agent-skills"
                        / "document-skills" / "8a1541c4a3ff"),
        "scope": "session",
        "dependencies": ["plugin-marketplaces"],
        "credential_refs": [],
        "current_usage_evidence": (
            "settings.json enabledPlugins has exactly one key, "
            "document-skills@anthropic-agent-skills: true. installed_plugins.json "
            "records three installs of it: user scope, plus two project scopes that "
            "differ only by the case of the path - 'D:\\Claude code' at 8a1541c4a3ff "
            "and 'd:\\Claude code' at the older f6656c1256d5. skills/ holds 19 "
            "(docx, pdf, pptx, xlsx, skill-creator, mcp-builder, webapp-testing, ...)"
        ),
        "migration_action": "port",
        "target": "hermes skills.external_dirs onto the cached skills/ - reference, do not copy",
        "smoke_test": "hermes lists the document skills and a spot-check one (e.g. docx) resolves from the cache",
        "gap_reason": (
            "Whether Hermes can load a Claude plugin bundle is not verified; the route "
            "that certainly works is mounting the cached skills/ as external dirs. And "
            "which of the 19 the cyx profile wants is a design decision - cyx already "
            "reaches docx/xlsx/pptx through the cyx-docs skill's own toolchain"
        ),
    },
    {
        "id": "hook-coding-journal",
        "kind": "memory-growth",
        "title": "coding-journal Stop hook - harvests programming questions into 技术档案/编程之路.md, from BOTH sides",
        "source_path": CLAUDE / "hooks",
        "scope": "persistent",
        "dependencies": ["memory-conversation-log"],
        "credential_refs": [],
        "current_usage_evidence": (
            "Registered as a Stop hook in settings.json (timeout 15), and it writes "
            "into the memory tree: JOURNAL_PATH = MEMORY_DIR/技术档案/编程之路.md, "
            "plus a 编程之路-待查.md candidate list. Its own header states the contract "
            "- it collects from lzt's side (origin.kind === 'human') AND cyx's side "
            "(promptSource === 'sdk' plus the filter.js [YYYY-MM-DD 周X HH:MM] prefix), "
            "and lzt specified the rules on 2026-09-30"
        ),
        "migration_action": "port",
        "target": (
            "hermes/exporter.py's records already carry the same classification this "
            "hook re-derives from transcripts; the journal becomes a consumer of the "
            "exported records rather than of Claude Code transcripts"
        ),
        "smoke_test": "a programming question asked over QQ appears in 编程之路.md, and a plain chat turn does not",
        "gap_reason": (
            "This is the sharpest casualty of the move and it would have been lost "
            "silently. Both of its inputs are Claude Code artifacts: a transcript with "
            "origin.kind/promptSource, and the filter.js timestamp prefix. Neither "
            "exists under Hermes. Its cyx-side half is a live feature lzt specified two "
            "days ago, so it must be re-pointed at the exporter's records, not dropped - "
            "but where that runs and how the [日期 周X 时间] rule is re-expressed are "
            "undecided. Note the rule is the cyx-transcript-human-message-detection "
            "lesson in code: filtering on promptSource alone over-collects by 541 rows"
        ),
    },
    {
        "id": "settings-hooks-commit-gate",
        "kind": "tooling",
        "title": "settings.json's other hooks - PreToolUse commit gate and the Stop beep",
        "source_path": CLAUDE / "settings.json",
        "scope": "session",
        "dependencies": [],
        "credential_refs": [],
        "current_usage_evidence": (
            "settings.json hooks has two phases. PreToolUse on matcher 'Bash(git commit*)' "
            "with a prompt-type hook that blocks the commit until /simplify has run this "
            "turn; Stop on matcher '' with two command hooks - beep.ps1, and the "
            "coding-journal hook inventoried separately above"
        ),
        "migration_action": "retire",
        "target": "nothing - both are affordances for lzt's own interactive dev sessions, and cyx has no commit loop to gate and no desk to beep at",
        "smoke_test": "n/a (nothing ported)",
    },
    {
        "id": "plugin-security-guidance",
        "kind": "tooling",
        "title": "security-guidance plugin - installed, never enabled",
        "source_path": CLAUDE / "plugins" / "security-guidance",
        "scope": "session",
        "dependencies": [],
        "credential_refs": [],
        "current_usage_evidence": (
            "Present with .claude-plugin/plugin.json (v2.0.0) and hooks/hooks.json "
            "registering four phases - SessionStart, UserPromptSubmit, PostToolUse, "
            "Stop - over 10 python helpers plus sg-python.sh. It is NOT in settings.json "
            "enabledPlugins, which lists only document-skills, so it is installed and "
            "inert here"
        ),
        "migration_action": "retire",
        "target": "nothing - a hook that injects security reminders into every turn would land in cyx's outbound text, which has no filter to strip it any more",
        "smoke_test": "n/a (nothing ported)",
    },
    {
        "id": "plugin-commit-commands",
        "kind": "tooling",
        "title": "commit-commands plugin - installed, never enabled (3 slash commands)",
        "source_path": CLAUDE / "plugins" / "commit-commands",
        "scope": "session",
        "dependencies": [],
        "credential_refs": [],
        "current_usage_evidence": (
            "Present with commands/commit.md, commands/commit-push-pr.md and "
            "commands/clean_gone.md plus .claude-plugin/plugin.json (v1.0.0, Anthropic). "
            "NOT in settings.json enabledPlugins"
        ),
        "migration_action": "retire",
        "target": "nothing - commit/push/PR are irreversible outbound actions and are on the red line set; cyx does not get them by default",
        "smoke_test": "n/a (nothing ported)",
    },
    {
        "id": "plugin-content-creator",
        "kind": "tooling",
        "title": "content-creator plugin - installed, never enabled (1 subagent)",
        "source_path": CLAUDE / "plugins" / "content-creator",
        "scope": "session",
        "dependencies": [],
        "credential_refs": [],
        "current_usage_evidence": (
            "Present with agents/content-creator.md and .claude-plugin/plugin.json "
            "(v1.0.0, third-party - ccplugins/awesome-claude-code-plugins). "
            "NOT in settings.json enabledPlugins"
        ),
        "migration_action": "retire",
        "target": "nothing - never enabled, so nothing is being taken away",
        "smoke_test": "n/a (nothing ported)",
    },
    {
        "id": "plugin-marketplaces",
        "kind": "tooling",
        "title": "plugin marketplace sources - where the plugin content above is fetched from",
        "source_path": CLAUDE / "plugins" / "known_marketplaces.json",
        "scope": "session",
        "dependencies": [],
        "credential_refs": [],
        "current_usage_evidence": (
            "known_marketplaces.json registers two github sources - anthropics/skills "
            "and anthropics/claude-plugins-official - both lastUpdated 2026-10-01; their "
            "clones sit under plugins/marketplaces/{anthropic-agent-skills,"
            "claude-plugins-official}. The four plugin directories beside them "
            "(commit-commands, content-creator, security-guidance) are not in "
            "installed_plugins.json"
        ),
        "migration_action": "retire",
        "target": "nothing - marketplace fetching is a Claude Code install-time feature; the two things it installed here are inventoried on their own rows",
        "smoke_test": "n/a (nothing ported)",
    },
    {
        "id": "agents-custom",
        "kind": "tooling",
        "title": "~/.claude/agents - 3 user-level subagents, all bound to lzt's dev projects",
        "source_path": CLAUDE / "agents",
        "scope": "session",
        "dependencies": [],
        "credential_refs": [],
        "current_usage_evidence": (
            "agents/ holds exactly three files, and their own frontmatter descriptions "
            "name their scope: exe-builder ('将 Electron 应用打包为 Windows 便携版 "
            ".exe'), kline-researcher ('K线图表库、交易模拟器、量化回测框架'), "
            "kline-ui-designer ('K线模拟器 UI 设计师')"
        ),
        "migration_action": "retire",
        "target": "nothing - these belong to the kline-simulator and pomodoro-timer work, which stays on Claude Code",
        "smoke_test": "n/a (nothing ported)",
    },
    {
        "id": "slash-commands",
        "kind": "tooling",
        "title": "slash commands - ~/.claude/commands does not exist; the only commands here come from a plugin",
        "source_path": CLAUDE / "commands",
        "scope": "session",
        "dependencies": [],
        "credential_refs": [],
        "current_usage_evidence": (
            "~/.claude/commands/ is absent - verified by listing the directory, so this "
            "row's fingerprint is a recorded 'missing'. The only command .md files in "
            "the workspace are the three inside plugins/commit-commands, inventoried on "
            "their own row. The other thing Claude Code exposes as a slash command is "
            "~/.claude/skills/*/SKILL.md, covered by the skill rows"
        ),
        "migration_action": "retire",
        "target": "nothing to port - the absence is the finding",
        "smoke_test": "n/a (nothing ported)",
    },
    {
        "id": "mcp-config-sources",
        "kind": "mcp",
        "title": "every place an MCP server can be declared here - one global entry, none project-level",
        "source_path": Path(r"C:\Users\ko'i\.claude.json"),
        "scope": "session",
        "dependencies": ["mcp-computer-use-windows"],
        "credential_refs": [],
        "current_usage_evidence": (
            "~/.claude.json top-level mcpServers = ['computer-use-windows'], one entry. "
            "The same file records 5 projects and none of them carries a project-level "
            "mcpServers block. A find for .mcp.json across D:\\Claude code to depth 3 "
            "returns nothing"
        ),
        "migration_action": "port",
        "target": "hermes config.yaml mcp_servers - the enumeration is the point: there is no second server hiding in a project file",
        "smoke_test": "the ported config lists exactly one server and hermes connects it",
    },
]


def _dir_digest(root: Path) -> tuple[str, int]:
    """Deterministic digest over a directory's files (relative path + content)."""
    h = hashlib.sha256()
    count = 0
    skip = {".git", "node_modules", "__pycache__", "dist", "dist2", "build", ".gradle", ".venv", "venv"}
    for path in sorted(p for p in root.rglob("*") if p.is_file()):
        if any(part in skip for part in path.parts):
            continue
        h.update(str(path.relative_to(root)).replace("\\", "/").encode("utf-8"))
        h.update(b"\0")
        h.update(hashlib.sha256(path.read_bytes()).digest())
        count += 1
    return h.hexdigest(), count


def fingerprint(source) -> dict:
    """Hash whatever `source` points at. Never raises - missing is a fact too."""
    if source is None:
        return {"present": False, "kind": "declared-only", "note": "no file backs this entry yet"}
    path = Path(source)
    try:
        if path.is_dir():
            digest, count = _dir_digest(path)
            return {"present": True, "kind": "dir", "path": str(path),
                    "sha256": digest, "file_count": count}
        if path.is_file():
            return {"present": True, "kind": "file", "path": str(path),
                    "size": path.stat().st_size,
                    "sha256": hashlib.sha256(path.read_bytes()).hexdigest()}
    except OSError as exc:
        return {"present": False, "kind": "error", "path": str(path), "note": str(exc)}
    return {"present": False, "kind": "missing", "path": str(path)}


def status_of(entry: dict) -> str:
    if entry.get("status_override"):
        return entry["status_override"]
    if entry.get("gap_reason"):
        return "blocked"
    if entry.get("migration_action") == "retire":
        return "not-applicable"
    return "inventoried"


def build() -> dict:
    items = []
    for entry in ENTRIES:
        record = {k: v for k, v in entry.items() if k != "source_path"}
        record["source_path"] = str(entry["source_path"]) if entry["source_path"] else None
        record["source_hash"] = fingerprint(entry["source_path"])
        record["status"] = status_of(entry)
        record["gap_reason"] = entry.get("gap_reason")
        record["status_evidence"] = entry.get("status_evidence")
        items.append(record)

    counts: dict[str, int] = {}
    by_action: dict[str, int] = {}
    for item in items:
        counts[item["status"]] = counts.get(item["status"], 0) + 1
        by_action[item["migration_action"]] = by_action.get(item["migration_action"], 0) + 1

    items.sort(key=lambda i: (KIND_ORDER.index(i["kind"]) if i["kind"] in KIND_ORDER else 99, i["id"]))

    return {
        "schema_version": 1,
        "generated_at": datetime.now(timezone.utc).astimezone().isoformat(),
        "generated_by": "cyx-chat/hermes/tools/capability_inventory.py",
        "note": (
            "This list IS the migration scope (spec.md §8.1). An item missing here "
            "is an item that will be silently lost. Credential entries record names "
            "only; no value is ever serialised."
        ),
        "status_vocabulary": {
            "inventoried": "recorded, nothing done yet",
            "ported": "code exists in the target layout",
            "verified": "smoke test actually run",
            "blocked": "an external condition stops it; see gap_reason",
            "not-applicable": "deliberately retired; nothing to port",
        },
        "totals": {"entries": len(items), "by_status": counts, "by_action": by_action},
        "entries": items,
    }


def render_md(data: dict) -> str:
    lines = [
        "# cyx -> Hermes capability inventory (M0)",
        "",
        f"Generated {data['generated_at']} by `{data['generated_by']}`.",
        "",
        "This list **is** the migration scope. An item absent from it is an item that "
        "gets silently lost, so absence is a bug in this file, not a saving.",
        "",
        f"**{data['totals']['entries']} entries** — "
        + ", ".join(f"{v} {k}" for k, v in sorted(data["totals"]["by_status"].items())),
        "",
        "Actions: " + ", ".join(f"`{k}` ×{v}" for k, v in sorted(data["totals"]["by_action"].items())),
        "",
    ]

    for kind in KIND_ORDER:
        group = [e for e in data["entries"] if e["kind"] == kind]
        if not group:
            continue
        lines += [f"## {kind}", ""]
        for e in group:
            fp = e["source_hash"]
            present = "present" if fp.get("present") else f"**{fp.get('kind', 'missing')}**"
            size = ""
            if fp.get("kind") == "dir":
                size = f", {fp.get('file_count')} files"
            elif fp.get("kind") == "file":
                size = f", {fp.get('size')} B"
            lines += [
                f"### `{e['id']}` — {e['title']}",
                "",
                f"- **status** `{e['status']}` · **action** `{e['migration_action']}` · **scope** `{e['scope']}`",
                f"- **source** `{e['source_path'] or '(declared only, no file yet)'}` ({present}{size})",
                f"- **evidence it is live** — {e['current_usage_evidence']}",
                f"- **target** — {e['target']}",
                f"- **smoke test** — {e['smoke_test']}",
            ]
            if e.get("dependencies"):
                lines.append(f"- **depends on** — {', '.join('`%s`' % d for d in e['dependencies'])}")
            if e.get("credential_refs"):
                lines.append(f"- **credentials** — {', '.join(e['credential_refs'])}")
            if e.get("gap_reason"):
                lines.append(f"- **BLOCKED** — {e['gap_reason']}")
            if e.get("status_evidence"):
                lines.append(f"- **status evidence** — {e['status_evidence']}")
            lines.append("")

    blocked = [e for e in data["entries"] if e["status"] == "blocked"]
    lines += [
        "## Blocked, and why",
        "",
        "Each of these needs something outside the codebase — a live account, a live "
        "platform, a physical device, or a decision only lzt can make. They are not "
        "failures; they are the part of the migration that cannot be finished alone.",
        "",
    ]
    for e in blocked:
        lines.append(f"- **`{e['id']}`** — {e['gap_reason']}")
    return "\n".join(lines) + "\n"


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--out-json", default=str(DEFAULT_JSON))
    ap.add_argument("--out-md", default=str(DEFAULT_MD))
    args = ap.parse_args()

    data = build()
    out_json = Path(args.out_json)
    out_md = Path(args.out_md)
    out_json.parent.mkdir(parents=True, exist_ok=True)
    out_json.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    out_md.write_text(render_md(data), encoding="utf-8")

    print(f"wrote {out_json}")
    print(f"wrote {out_md}")
    print(f"  {data['totals']['entries']} entries: "
          + ", ".join(f"{v} {k}" for k, v in sorted(data['totals']['by_status'].items())))
    missing = [e["id"] for e in data["entries"] if not e["source_hash"].get("present")]
    if missing:
        print(f"  sources not found on disk ({len(missing)}): {', '.join(missing)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
