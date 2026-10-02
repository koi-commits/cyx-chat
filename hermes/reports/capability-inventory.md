# cyx -> Hermes capability inventory (M0)

Generated 2026-10-02T13:20:22.577708+08:00 by `cyx-chat/hermes/tools/capability_inventory.py`.

This list **is** the migration scope. An item absent from it is an item that gets silently lost, so absence is a bug in this file, not a saving.

**61 entries** — 8 blocked, 43 inventoried, 10 not-applicable

Actions: `port` ×36, `replace` ×8, `retire` ×10, `reuse` ×7

## transport

### `cc-connect` — cc-connect - bridges the QQ WebSocket to a Claude Code process per project

- **status** `not-applicable` · **action** `retire` · **scope** `runtime`
- **source** `C:\Users\ko'i\.cc-connect\config.toml` (present, 343 B)
- **evidence it is live** — config.toml [[projects]] name='cyx-chat', agent type 'claudecode', platform 'qq' -> ws://127.0.0.1:3002
- **target** — -
- **smoke test** — n/a (retired): confirm no cc-connect.exe process remains
- **depends on** — `filter-gate`

### `filter-gate` — filter.js outbound gate - machine-text filter, CQ<->OneBot transcode, sticker injection

- **status** `inventoried` · **action** `port` · **scope** `runtime`
- **source** `D:\Claude code\cyx-chat\proxy\filter.js` (present, 111307 B)
- **evidence it is live** — CLAUDE.md filter rules table; :3002/:3003 in config/identity.json; cc-connect ws_url points at :3002
- **target** — cyx-runtime plugin: format conversation for QQ official API; machine-text gate moves to an outbound transform
- **smoke test** — feed the fixture corpus through the ported gate; 6 machine-text samples must be dropped, 5 conversational samples must pass
- **depends on** — `llbot-bridge`

### `llbot-bridge` — LLBot qq-protocol bridge (OneBot-11 over WebSocket)

- **status** `not-applicable` · **action** `retire` · **scope** `runtime`
- **source** `D:\LLBot\bin\llbot\llbot.js` (present, 2698648 B)
- **evidence it is live** — CLAUDE.md start.bat table row 'cyx-llbot'; ports 3001/3080 in config/identity.json
- **target** — -
- **smoke test** — n/a (retired): confirm :3001 is not listening and no llbot.js process remains
- **credentials** — llbot auth_token.txt, llbot qq-session-3981196346.json

### `sticker-collector` — sticker-collector.js - harvests lzt's stickers from LLBot logs into the local library

- **status** `inventoried` · **action** `port` · **scope** `runtime`
- **source** `D:\Claude code\cyx-chat\memory\sticker-collector.js` (present, 6338 B)
- **evidence it is live** — start.bat row 'cyx-sticker'; stickers/from-lzt/ holds 3 collected files
- **target** — cyx-runtime observation: inbound message attachments contain the sticker directly on the official API
- **smoke test** — feed a fixture inbound message with an image attachment; one library row must be appended
- **depends on** — `llbot-bridge`

### `watch-supervisor` — watch.js - log tailer, conversation recorder, health monitor, distill trigger, LLBot restarter

- **status** `inventoried` · **action** `port` · **scope** `runtime`
- **source** `D:\Claude code\cyx-chat\memory\watch.js` (present, 180811 B)
- **evidence it is live** — start.bat row 'cyx-watch'; 16 sibling watch-*.test.js guardians in memory/
- **target** — split: conversation recording -> history_reader.py/export_since; health+restart -> Hermes gateway supervision; distill triggering -> memory worker
- **smoke test** — replay a captured LLBot log tail; the exporter must append exactly the new turns and advance the watermark
- **depends on** — `llbot-bridge`, `distill-pipeline`

## identity

### `identity-contract` — config/identity.json + identity.js - single source for memory dir and ports

- **status** `inventoried` · **action** `replace` · **scope** `persistent`
- **source** `D:\Claude code\cyx-chat\config\identity.json` (present, 523 B)
- **evidence it is live** — required by memory/distill/constants.js and memory/distill/api.js
- **target** — hermes/config.example.yaml + cyx-runtime paths module; memory dir stays, ports go
- **smoke test** — import the paths module; memoryDir must resolve to the existing memory tree

### `lzt-binding` — Binding from person 'lzt' to the QQ openid the bot actually sees

- **status** `blocked` · **action** `port` · **scope** `persistent`
- **source** `(declared only, no file yet)` (**declared-only**)
- **evidence it is live** — runtime-facts.json: sessions.session_key = 'agent:main:qqbot:dm:<32 uppercase hex chars>' - the openid is 32 hex chars, not a QQ number (the value itself is withheld; it identifies lzt)
- **target** — hermes/config.yaml binding record {person_id, platform, bot_app_ref, openid, verified_at}
- **smoke test** — resolve the configured openid against the stored binding; mismatch must fail loudly rather than address a stranger
- **BLOCKED** — The openid in state.db comes from a session started 2026-10-01 before any cyx work; it has not been confirmed to be lzt. Confirming it requires the bot to be online and lzt to send a message - an external condition.

## credential

### `cred-dashscope` — DashScope key for qwen3-asr-flash transcription and Qwen-VL sticker/photo description

- **status** `inventoried` · **action** `port` · **scope** `persistent`
- **source** `D:\Claude code\cyx-chat\proxy\secrets.json` (present, 2 B)
- **evidence it is live** — CLAUDE.md capability table rows cyx-video / cyx-notes name qwen3-asr-flash; skills reference tools/transcribe.py
- **target** — hermes .env, injected into the ported skills' environment
- **smoke test** — transcribe a 3-second fixture wav; expect non-empty text
- **depends on** — `skill-video`, `skill-notes`
- **credentials** — dashscope key (see secrets.json)

### `cred-deepseek` — deepseek API key used by the bot model, distill and the physio generator

- **status** `inventoried` · **action** `reuse` · **scope** `persistent`
- **source** `C:\Users\ko'i\AppData\Local\hermes\.env` (present, 27222 B)
- **evidence it is live** — runtime-facts.json model.credential_source_names
- **target** — unchanged; distill's separate key read from ~/.claude/settings.json is what goes away
- **smoke test** — a one-token completion must return 200
- **credentials** — DEEPSEEK_API_KEY

### `cred-llbot` — LLBot auth_token and the qq-session file (the only scan-free login credential)

- **status** `not-applicable` · **action** `retire` · **scope** `persistent`
- **source** `D:\LLBot\bin\llbot\data` (present, 446 files)
- **evidence it is live** — CLAUDE.md troubleshooting: session file is the sole scan-free credential; watch.js must never rename it
- **target** — - (must NOT be deleted: keep as the rollback path, untouched, until M5 observation passes)
- **smoke test** — n/a (retired): files must still exist byte-identical after cutover
- **depends on** — `llbot-bridge`
- **credentials** — auth_token.txt, qq-session-3981196346.json

### `cred-qqbot` — QQ official bot app id + client secret

- **status** `inventoried` · **action** `reuse` · **scope** `persistent`
- **source** `C:\Users\ko'i\AppData\Local\hermes\.env` (present, 27222 B)
- **evidence it is live** — runtime-facts.json qq_platform.present_settings lists all five; allow_all_users is false
- **target** — unchanged - already in the Hermes home
- **smoke test** — GET the token endpoint with these credentials; expect HTTP 200 and a non-empty access_token
- **credentials** — QQ_APP_ID, QQ_CLIENT_SECRET, QQ_ALLOWED_USERS, QQ_ALLOW_ALL_USERS, QQBOT_HOME_CHANNEL

## persona

### `persona-card` — cyx-persona.md - the character card proper

- **status** `inventoried` · **action** `port` · **scope** `persistent`
- **source** `D:\Claude code\.claude\projects\D--Claude-code\memory\我们的记忆\cyx-persona.md` (present, 11627 B)
- **evidence it is live** — CLAUDE.md 记忆文件 table L2 常驻; MEMORY.md index line 1
- **target** — resident section of load_context; also the human-editable SOUL input
- **smoke test** — load_context output must contain an exact substring drawn from the card

### `persona-environment` — cyx-environment.md - time/place rules (real date, Jiangke repeat-year schedule)

- **status** `inventoried` · **action** `port` · **scope** `persistent`
- **source** `D:\Claude code\.claude\projects\D--Claude-code\memory\我们的记忆\cyx-environment.md` (present, 2839 B)
- **evidence it is live** — CLAUDE.md 记忆文件 table L2 常驻; cross-referenced by skill cyx-qq
- **target** — resident section of load_context
- **smoke test** — load_context output must contain the environment heading

### `persona-immutability-rule` — persona-card-immutability.md - who may edit the character card, and the one hard line

- **status** `inventoried` · **action** `port` · **scope** `persistent`
- **source** `D:\Claude code\.claude\projects\D--Claude-code\memory\persona-card-immutability.md` (present, 1420 B)
- **evidence it is live** — MEMORY.md index line 5
- **target** — hermes README policy note; the rule itself stays in the memory tree
- **smoke test** — documented review: the rule text is quoted verbatim in hermes/README.md

### `persona-lang-habits` — lzt-language-habits.md - how lzt actually talks, so replies match

- **status** `inventoried` · **action** `port` · **scope** `persistent`
- **source** `D:\Claude code\.claude\projects\D--Claude-code\memory\我们的记忆\lzt-language-habits.md` (present, 33161 B)
- **evidence it is live** — CLAUDE.md 记忆文件 table L2 常驻; distill writes it (step 2.7)
- **target** — resident section of load_context
- **smoke test** — load_context output must contain the language-habits heading
- **depends on** — `distill-pipeline`

### `persona-lzt` — lzt-persona.md - deep profile of the person on the other end

- **status** `inventoried` · **action** `port` · **scope** `persistent`
- **source** `D:\Claude code\.claude\projects\D--Claude-code\memory\我们的记忆\lzt-persona.md` (present, 10857 B)
- **evidence it is live** — CLAUDE.md 记忆文件 table L2 常驻; MEMORY.md index line 2
- **target** — resident section of load_context
- **smoke test** — load_context output must contain the lzt persona heading

### `persona-now` — memory-now.md - 'who I am right now': identity anchor, relationship state, 7-day hot facts

- **status** `inventoried` · **action** `port` · **scope** `persistent`
- **source** `D:\Claude code\.claude\projects\D--Claude-code\memory\我们的记忆\memory-now.md` (present, 21620 B)
- **evidence it is live** — CLAUDE.md 记忆文件 table marks it L2 常驻, rebuilt by every distill
- **target** — load_context(session, revision) - resident section
- **smoke test** — load_context must return a string containing the identity anchor line
- **depends on** — `distill-pipeline`

### `persona-supplements` — cyx-persona-supplements.md - append-only log of long-term character changes

- **status** `inventoried` · **action** `port` · **scope** `persistent`
- **source** `D:\Claude code\.claude\projects\D--Claude-code\memory\我们的记忆\cyx-persona-supplements.md` (present, 876439 B)
- **evidence it is live** — CLAUDE.md 记忆文件 table L1 按需; distill step 1 writes it
- **target** — search_memory scope='supplements'
- **smoke test** — search_memory for a term known to be in the file returns it with a path citation
- **depends on** — `distill-pipeline`

## memory

### `memory-chapter-cards` — 时间线 chapter cards - periodic narrative summaries of a stretch of conversation

- **status** `inventoried` · **action** `port` · **scope** `persistent`
- **source** `D:\Claude code\.claude\projects\D--Claude-code\memory\时间线` (present, 7 files)
- **evidence it is live** — CLAUDE.md 章节体检: distill step 6.5 every 7 days
- **target** — worker step 6.5
- **smoke test** — force the 7-day gate; a proposal file is produced, unchanged cards are not rewritten
- **depends on** — `distill-pipeline`

### `memory-conversation-log` — 时间线/cyx-conversation-log.md - the L0 raw record; the only ground truth

- **status** `inventoried` · **action** `port` · **scope** `persistent`
- **source** `D:\Claude code\.claude\projects\D--Claude-code\memory\时间线\cyx-conversation-log.md` (present, 789658 B)
- **evidence it is live** — CLAUDE.md 五流写入: watch.js appends, nothing else may; '绝不截断真相'
- **target** — history_reader.py appends native turns here in the same format; distill reads it unchanged
- **smoke test** — append a fixture turn; byte-diff shows exactly one appended block and no rewrite of prior bytes
- **depends on** — `watch-supervisor`

### `memory-index` — memory-index.json - the sole commit point and the only file needing backup

- **status** `inventoried` · **action** `reuse` · **scope** `persistent`
- **source** `D:\Claude code\.claude\projects\D--Claude-code\memory\我们的记忆\memory-index.json` (present, 196469 B)
- **evidence it is live** — CLAUDE.md 五流写入 & 提交点 section
- **target** — unchanged - the worker writes it through the same atomic writer
- **smoke test** — run the worker in --dry mode; index.json mtime and hash must be unchanged
- **depends on** — `distill-pipeline`

### `memory-index-md` — memory-index.md - human-readable derived view of the index

- **status** `inventoried` · **action** `reuse` · **scope** `persistent`
- **source** `D:\Claude code\.claude\projects\D--Claude-code\memory\我们的记忆\memory-index.md` (present, 45998 B)
- **evidence it is live** — CLAUDE.md: pure derivation, regenerating restores it
- **target** — unchanged
- **smoke test** — regenerate from index.json; output must be byte-identical
- **depends on** — `memory-index`

### `memory-learning-notes` — 学习笔记/ - structured study notes written by the cyx-notes skill

- **status** `inventoried` · **action** `port` · **scope** `persistent`
- **source** `D:\Claude code\.claude\projects\D--Claude-code\memory\学习笔记` (present, 19 files)
- **evidence it is live** — baseline-hashes.json class memory_notes; CLAUDE.md capability table row cyx-notes
- **target** — unchanged location; the ported skill must keep writing there
- **smoke test** — run the ported skill against a 10-second fixture video; one note file appears under the memory tree
- **depends on** — `skill-notes`

### `tech-log` — 技术档案/tech-log.md - technical work ledger, deliberately separate from the emotional memory

- **status** `inventoried` · **action** `port` · **scope** `persistent`
- **source** `D:\Claude code\.claude\projects\D--Claude-code\memory\技术档案\tech-log.md` (present, 297462 B)
- **evidence it is live** — CLAUDE.md tech-log section: written by distill step 2.5, quick-reference table rebuilt each write
- **target** — worker step 2.5, path injected from config rather than hardcoded
- **smoke test** — worker --dry on a fixture technical exchange proposes exactly one tech-log row
- **depends on** — `distill-pipeline`

## memory-growth

### `atomic-write` — atomic-write.js - tmp->rename with backoff retry on EPERM/EBUSY/EACCES/EEXIST

- **status** `inventoried` · **action** `port` · **scope** `runtime`
- **source** `D:\Claude code\cyx-chat\memory\atomic-write.js` (present, 4705 B)
- **evidence it is live** — CLAUDE.md pitfall: second rename on the same file always fails on Windows; every write site routed through this
- **target** — shared by the worker and the exporter
- **smoke test** — write the same path twice in one process; both succeed

### `distill-coupling-api` — distill/api.js - reads Claude Code's settings.json for base URL and auth token

- **status** `inventoried` · **action** `replace` · **scope** `runtime`
- **source** `D:\Claude code\cyx-chat\memory\distill\api.js` (present, 7233 B)
- **evidence it is live** — api.js lines 25-32 read paths.claudeSettings
- **target** — endpoint + key from env (DEEPSEEK_API_KEY), no Claude Code file read
- **smoke test** — static assert: no 'claudeSettings' reference under the worker's tree; a live call succeeds with env-only config
- **depends on** — `distill-pipeline`
- **credentials** — ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN

### `distill-coupling-checkpoint` — distill/constants.js - CHECKPOINT path hardcoded to the watch.js checkpoint file

- **status** `inventoried` · **action** `replace` · **scope** `runtime`
- **source** `D:\Claude code\cyx-chat\memory\distill\constants.js` (present, 11068 B)
- **evidence it is live** — constants.js lines 14-16: CHECKPOINT = logs/watch-checkpoint.json
- **target** — hermes-side watermark file, injected; distill must not know where the checkpoint lives
- **smoke test** — static assert: no source file under the worker's tree contains the literal 'watch-checkpoint'
- **depends on** — `distill-pipeline`, `watch-supervisor`

### `distill-pipeline` — distill.js + memory/distill/* - classify, dedupe, saga, lifecycle, merge, atomic write

- **status** `inventoried` · **action** `port` · **scope** `persistent`
- **source** `D:\Claude code\cyx-chat\memory\distill.js` (present, 3511 B)
- **evidence it is live** — CLAUDE.md 架构 diagram; 8 sibling distill-*.test.js guardians
- **target** — memory-worker.js; the two Claude-Code couplings (constants.js checkpoint path, api.js settings.json) must be broken
- **smoke test** — run the worker with --fixture; no real memory file may change
- **depends on** — `memory-conversation-log`
- **credentials** — ANTHROPIC_BASE_URL/ANTHROPIC_AUTH_TOKEN via ~/.claude/settings.json, DEEPSEEK_API_KEY

### `hook-coding-journal` — coding-journal Stop hook - harvests programming questions into 技术档案/编程之路.md, from BOTH sides

- **status** `blocked` · **action** `port` · **scope** `persistent`
- **source** `D:\Claude code\.claude\hooks` (present, 9 files)
- **evidence it is live** — Registered as a Stop hook in settings.json (timeout 15), and it writes into the memory tree: JOURNAL_PATH = MEMORY_DIR/技术档案/编程之路.md, plus a 编程之路-待查.md candidate list. Its own header states the contract - it collects from lzt's side (origin.kind === 'human') AND cyx's side (promptSource === 'sdk' plus the filter.js [YYYY-MM-DD 周X HH:MM] prefix), and lzt specified the rules on 2026-09-30
- **target** — hermes/exporter.py's records already carry the same classification this hook re-derives from transcripts; the journal becomes a consumer of the exported records rather than of Claude Code transcripts
- **smoke test** — a programming question asked over QQ appears in 编程之路.md, and a plain chat turn does not
- **depends on** — `memory-conversation-log`
- **BLOCKED** — This is the sharpest casualty of the move and it would have been lost silently. Both of its inputs are Claude Code artifacts: a transcript with origin.kind/promptSource, and the filter.js timestamp prefix. Neither exists under Hermes. Its cyx-side half is a live feature lzt specified two days ago, so it must be re-pointed at the exporter's records, not dropped - but where that runs and how the [日期 周X 时间] rule is re-expressed are undecided. Note the rule is the cyx-transcript-human-message-detection lesson in code: filtering on promptSource alone over-collects by 541 rows

### `index-backup` — index-backup.js - rolling .bak-1..5 of the sole commit point, with corruption recovery

- **status** `inventoried` · **action** `port` · **scope** `runtime`
- **source** `D:\Claude code\cyx-chat\memory\index-backup.js` (present, 3952 B)
- **evidence it is live** — CLAUDE.md 五流写入: index.json 是唯一需备份的真相源
- **target** — worker pre-commit step
- **smoke test** — corrupt index.json; the next worker run must recover from .bak-1 and report it
- **depends on** — `memory-index`

### `roll-log` — roll-log.js - caps the resident read window by rolling the tail

- **status** `inventoried` · **action** `port` · **scope** `runtime`
- **source** `D:\Claude code\cyx-chat\memory\roll-log.js` (present, 5533 B)
- **evidence it is live** — CLAUDE.md L2 常驻含对话日志末尾200行; roll-log is the mechanism
- **target** — load_context windowing
- **smoke test** — load_context output length stays bounded as the log grows past the cap
- **depends on** — `memory-conversation-log`

## skill

### `plugin-document-skills` — document-skills plugin - the only plugin enabled in this workspace (19 skills)

- **status** `blocked` · **action** `port` · **scope** `session`
- **source** `D:\Claude code\.claude\plugins\cache\anthropic-agent-skills\document-skills\8a1541c4a3ff` (present, 432 files)
- **evidence it is live** — settings.json enabledPlugins has exactly one key, document-skills@anthropic-agent-skills: true. installed_plugins.json records three installs of it: user scope, plus two project scopes that differ only by the case of the path - 'D:\Claude code' at 8a1541c4a3ff and 'd:\Claude code' at the older f6656c1256d5. skills/ holds 19 (docx, pdf, pptx, xlsx, skill-creator, mcp-builder, webapp-testing, ...)
- **target** — hermes skills.external_dirs onto the cached skills/ - reference, do not copy
- **smoke test** — hermes lists the document skills and a spot-check one (e.g. docx) resolves from the cache
- **depends on** — `plugin-marketplaces`
- **BLOCKED** — Whether Hermes can load a Claude plugin bundle is not verified; the route that certainly works is mounting the cached skills/ as external dirs. And which of the 19 the cyx profile wants is a design decision - cyx already reaches docx/xlsx/pptx through the cyx-docs skill's own toolchain

### `skill-browser` — cyx-browser - OpenCLI browser driving under a dedicated profile

- **status** `inventoried` · **action** `port` · **scope** `session`
- **source** `D:\Claude code\cyx-chat\.claude\skills\cyx-browser` (present, 1 files)
- **evidence it is live** — .claude/settings.json permissions.allow lists Skill(cyx-browser)
- **target** — hermes/skills/cyx-browser/SKILL.md
- **smoke test** — opencli reports the profile; a page title read succeeds with Chrome visible
- **credentials** — opencli profile s964md47

### `skill-docs` — cyx-docs - docx/xlsx/pptx/pdf generation

- **status** `inventoried` · **action** `port` · **scope** `session`
- **source** `D:\Claude code\cyx-chat\.claude\skills\cyx-docs` (present, 1 files)
- **evidence it is live** — .claude/settings.json permissions.allow lists Skill(cyx-docs); libs under D:/tools/py-docs
- **target** — hermes/skills/cyx-docs/SKILL.md
- **smoke test** — import docx, openpyxl, pptx, reportlab from the documented interpreter

### `skill-notes` — cyx-notes - video -> transcript -> structured study note in the Obsidian memory tree

- **status** `inventoried` · **action** `port` · **scope** `session`
- **source** `D:\Claude code\cyx-chat\.claude\skills\cyx-notes` (present, 1 files)
- **evidence it is live** — CLAUDE.md capability table row cyx-notes; skill body names tools/transcribe.py
- **target** — hermes/skills/cyx-notes/SKILL.md
- **smoke test** — the documented note output path resolves inside the memory tree, not D:/学习笔记 (retired)
- **depends on** — `cred-dashscope`, `memory-learning-notes`

### `skill-physio` — cyx-physio - how the character reads and reacts to the band snapshot

- **status** `inventoried` · **action** `port` · **scope** `session`
- **source** `D:\Claude code\cyx-chat\.claude\skills\cyx-physio` (present, 1 files)
- **evidence it is live** — .claude/settings.json permissions.allow lists Skill(cyx-physio)
- **target** — hermes/skills/cyx-physio/SKILL.md
- **smoke test** — the skill points at Hermes-hosted endpoints, not the retired :8090
- **depends on** — `sensing-core`

### `skill-qq` — cyx-qq - the character's own rules: chat conduct, memory loading order, heavy-tool triggers, red lines

- **status** `inventoried` · **action** `port` · **scope** `session`
- **source** `D:\Claude code\cyx-chat\.claude\skills\cyx-qq` (present, 2 files)
- **evidence it is live** — .claude/settings.json permissions.allow lists Skill(cyx-qq); CLAUDE.md says load it on startup
- **target** — hermes/skills/cyx-qq/SKILL.md
- **smoke test** — the skill index lists cyx-qq with a description under the 1024-char limit
- **depends on** — `persona-card`

### `skill-video` — cyx-video - yt-dlp download, ffmpeg audio extraction, DashScope transcription

- **status** `inventoried` · **action** `port` · **scope** `session`
- **source** `D:\Claude code\cyx-chat\.claude\skills\cyx-video` (present, 1 files)
- **evidence it is live** — .claude/settings.json permissions.allow lists Skill(cyx-video)
- **target** — hermes/skills/cyx-video/SKILL.md; binaries stay on D:
- **smoke test** — yt-dlp --version and ffmpeg -version resolve from the ported skill's documented paths
- **depends on** — `cred-dashscope`

### `skill-web` — cyx-web - web search and page reading

- **status** `inventoried` · **action** `port` · **scope** `session`
- **source** `D:\Claude code\cyx-chat\.claude\skills\cyx-web` (present, 1 files)
- **evidence it is live** — .claude/settings.json permissions.allow lists Skill(cyx-web)
- **target** — hermes/skills/cyx-web/SKILL.md + tool mapping to Hermes web tools
- **smoke test** — one search against a stable query returns at least one result

### `skills-global-effective` — The effective global skill set (~/.claude/skills, 53 entries; 39 symlinked into ~/.agents/skills)

- **status** `blocked` · **action** `port` · **scope** `session`
- **source** `D:\Claude code\.claude\skills` (present, 244 files)
- **evidence it is live** — baseline-hashes.json class claude_skills (221 files) and global_skills (196 files)
- **target** — hermes config skills.external_dirs pointing at the existing directories - reference, do not copy
- **smoke test** — hermes lists the external skills; a spot-check skill resolves from the external dir
- **BLOCKED** — Hermes loads project skills only when the root is in skills.trusted_project_dirs, and create never lands in external_dirs. Which of the 53 are actually wanted in the cyx profile is a design decision that has not been made.

## mcp

### `mcp-computer-use-windows` — computer-use-windows - desktop screenshot/click/type MCP server

- **status** `blocked` · **action** `port` · **scope** `runtime`
- **source** `D:\tools\windows-computer-use-skill\dist\cli.js` (present, 299 B)
- **evidence it is live** — ~/.claude.json mcpServers['computer-use-windows'] with argv cmd /c node .../dist/cli.js
- **target** — hermes config.yaml mcp_servers.computer-use-windows (command/args/env are a near-direct translation)
- **smoke test** — hermes connects the server and lists its 24 tools
- **BLOCKED** — Whether cyx should hold desktop-control capability at all is a user decision (red line: system-level destruction). Not defaulted on.

### `mcp-config-sources` — every place an MCP server can be declared here - one global entry, none project-level

- **status** `inventoried` · **action** `port` · **scope** `session`
- **source** `C:\Users\ko'i\.claude.json` (present, 56980 B)
- **evidence it is live** — ~/.claude.json top-level mcpServers = ['computer-use-windows'], one entry. The same file records 5 projects and none of them carries a project-level mcpServers block. A find for .mcp.json across D:\Claude code to depth 3 returns nothing
- **target** — hermes config.yaml mcp_servers - the enumeration is the point: there is no second server hiding in a project file
- **smoke test** — the ported config lists exactly one server and hermes connects it
- **depends on** — `mcp-computer-use-windows`

## output

### `face-map` — proxy/face-map.json + skills/cyx-qq/references/qq-expressions.md - unicode emoji <-> QQ face ids

- **status** `blocked` · **action** `replace` · **scope** `persistent`
- **source** `D:\Claude code\cyx-chat\proxy\face-map.json` (present, 4010 B)
- **evidence it is live** — CLAUDE.md filter rules row 'Unicode emoji ... 38条映射'
- **target** — QQ official API uses its own face id space; the map must be re-derived, not copied
- **smoke test** — each mapped id in the new table is accepted by the platform (send one of each in a test channel)
- **BLOCKED** — The official bot API's face id space differs from OneBot's. Re-deriving it requires live sends - an external condition.

### `sanitize-module` — proxy/sanitize.js - the machine-text gate (error bodies, English narration, NO_REPLY sentinel)

- **status** `inventoried` · **action** `port` · **scope** `runtime`
- **source** `D:\Claude code\cyx-chat\proxy\sanitize.js` (present, 8561 B)
- **evidence it is live** — CLAUDE.md pitfall: 7 x 'API Error: 402' reached lzt on 2026-09-19; guards sanitize.test.js (27 cases) + e2e segments 9h-9k
- **target** — cyx-runtime outbound transform_llm_output hook
- **smoke test** — 27 unit cases + the 6 machine-text / 5 conversational e2e fixture pairs all behave
- **depends on** — `filter-gate`

### `sticker-library` — stickers/ - 48 favourites, 3 collected from lzt, plus sticker-library.json metadata and Qwen-VL descriptions

- **status** `inventoried` · **action** `port` · **scope** `persistent`
- **source** `D:\Claude code\cyx-chat\stickers` (present, 1117 files)
- **evidence it is live** — CLAUDE.md 贴纸系统 section; directory counts 48 / 3
- **target** — unchanged files; the outbound sticker marker is re-expressed as a QQ official-API media segment
- **smoke test** — render one favourite sticker through the new outbound path and confirm the bytes match the source png
- **depends on** — `sticker-collector`

## sensing

### `sensing-android` — Native Android app (com.cyx.physio) - foreground service streaming BLE 0x2A37

- **status** `blocked` · **action** `reuse` · **scope** `runtime`
- **source** `D:\Claude code\cyx-physio\android` (present, 16 files)
- **evidence it is live** — CLAUDE.md 切片 14: replaces the PC BLE bridge; WS :15801
- **target** — unchanged; it only ever talked to core
- **smoke test** — the app's status light goes green and core logs a frame within 60s with the band worn
- **depends on** — `sensing-core`
- **credentials** — Tailscale device key
- **BLOCKED** — Requires the phone, the band worn, and Tailscale up - physical conditions not available to the implementer.

### `sensing-core` — cyx-physio core - WS :15801 receiver, SQLite history, snapshot, HTTP :8090

- **status** `inventoried` · **action** `port` · **scope** `runtime`
- **source** `D:\Claude code\cyx-physio\core\src\index.js` (present, 21008 B)
- **evidence it is live** — cyx-physio start.bat; physio-now.json last written 2026-09-29 22:22
- **target** — unchanged service; the cyx side reads it through a per-turn snapshot instead of an L2 file
- **smoke test** — GET /health returns ok and /now returns a snapshot with a freshness field

### `sensing-forwarder` — physio_forwarder.py - cloud polling sidecar for activity/sleep/steps (--no-hr)

- **status** `blocked` · **action** `reuse` · **scope** `runtime`
- **source** `D:\Claude code\cyx-physio\core\forwarder\physio_forwarder.py` (present, 24547 B)
- **evidence it is live** — CLAUDE.md 数据源 ②; start.bat starts it with --no-hr
- **target** — unchanged
- **smoke test** — one poll cycle lands an activity row in physio.db
- **depends on** — `sensing-core`
- **credentials** — Mi Fitness session_state.json
- **BLOCKED** — Holds a live Xiaomi account session; re-authenticating is an external condition.

## care

### `care-inject-client` — inject-client.js + generator.js - posts care text into filter.js :3003 for delivery as cyx

- **status** `inventoried` · **action** `replace` · **scope** `runtime`
- **source** `D:\Claude code\cyx-physio\core\src\inject-client.js` (present, 1350 B)
- **evidence it is live** — CLAUDE.md: grace 的真实来源是 filter.js 检测'马上睡'; /inject/health ccAlive probe
- **target** — Hermes inject_message behind allow_gateway_injection, wrapped by care.py with a durable care_event_id
- **smoke test** — an injected care line arrives as a cyx turn, and get_care_status(event_id) reflects the real outcome
- **depends on** — `filter-gate`, `trigger-engine`

### `care-ladder` — ladder.js - the output fallback ladder (gate -> realtime -> phrase library -> floor)

- **status** `inventoried` · **action** `replace` · **scope** `runtime`
- **source** `D:\Claude code\cyx-physio\core\src\ladder.js` (present, 4650 B)
- **evidence it is live** — CLAUDE.md 出站 section: engine -> ladder.deliver -> outbound.jsonl
- **target** — care.py submit_care + a real receipt; the false 'delivered' receipt at ladder.js:60-61 must not survive
- **smoke test** — with the outlet down, a care event must reach state 'failed' or 'unknown' - never 'accepted'
- **depends on** — `trigger-engine`, `phrase-library`

### `outbound-ledger` — core/data/outbound.jsonl - local record of every care delivery attempt

- **status** `inventoried` · **action** `replace` · **scope** `persistent`
- **source** `D:\Claude code\cyx-physio\core\data\outbound.jsonl` (present, 48177 B)
- **evidence it is live** — CLAUDE.md 出站: engine -> ladder.deliver -> outbound.jsonl
- **target** — care.py's own outbox + the Hermes delivery ledger for the cross-check
- **smoke test** — after a care cycle, both the local outbox and the ledger row agree on the outcome
- **depends on** — `care-ladder`

### `phrase-library` — phrase-library.js + data/phrase-library.json - pre-written care lines so care survives a cold model

- **status** `inventoried` · **action** `reuse` · **scope** `persistent`
- **source** `D:\Claude code\cyx-physio\core\src\phrase-library.js` (present, 3631 B)
- **evidence it is live** — CLAUDE.md 兜底梯子 stage 3; core/data/phrase-library.json exists
- **target** — unchanged; consumed by care.py's fallback stage
- **smoke test** — pick a line for scene=deepnight; a non-empty string comes back with a stable selection key

### `trigger-engine` — trigger-engine.js + 5 triggers (deepnight, sedentary, workout, safety, deviceDown)

- **status** `inventoried` · **action** `port` · **scope** `runtime`
- **source** `D:\Claude code\cyx-physio\core\src\trigger-engine.js` (present, 2801 B)
- **evidence it is live** — CLAUDE.md 触发引擎 section; priority arbitration table; five POST /trigger/<id>/enable debug endpoints
- **target** — unchanged engine; care events are re-delivered through submit_care instead of the inject socket
- **smoke test** — POST /trigger/safety/force produces exactly one care event with priority 400
- **depends on** — `sensing-core`

## tooling

### `agents-custom` — ~/.claude/agents - 3 user-level subagents, all bound to lzt's dev projects

- **status** `not-applicable` · **action** `retire` · **scope** `session`
- **source** `D:\Claude code\.claude\agents` (present, 3 files)
- **evidence it is live** — agents/ holds exactly three files, and their own frontmatter descriptions name their scope: exe-builder ('将 Electron 应用打包为 Windows 便携版 .exe'), kline-researcher ('K线图表库、交易模拟器、量化回测框架'), kline-ui-designer ('K线模拟器 UI 设计师')
- **target** — nothing - these belong to the kline-simulator and pomodoro-timer work, which stays on Claude Code
- **smoke test** — n/a (nothing ported)

### `plugin-commit-commands` — commit-commands plugin - installed, never enabled (3 slash commands)

- **status** `not-applicable` · **action** `retire` · **scope** `session`
- **source** `D:\Claude code\.claude\plugins\commit-commands` (present, 5 files)
- **evidence it is live** — Present with commands/commit.md, commands/commit-push-pr.md and commands/clean_gone.md plus .claude-plugin/plugin.json (v1.0.0, Anthropic). NOT in settings.json enabledPlugins
- **target** — nothing - commit/push/PR are irreversible outbound actions and are on the red line set; cyx does not get them by default
- **smoke test** — n/a (nothing ported)

### `plugin-content-creator` — content-creator plugin - installed, never enabled (1 subagent)

- **status** `not-applicable` · **action** `retire` · **scope** `session`
- **source** `D:\Claude code\.claude\plugins\content-creator` (present, 2 files)
- **evidence it is live** — Present with agents/content-creator.md and .claude-plugin/plugin.json (v1.0.0, third-party - ccplugins/awesome-claude-code-plugins). NOT in settings.json enabledPlugins
- **target** — nothing - never enabled, so nothing is being taken away
- **smoke test** — n/a (nothing ported)

### `plugin-marketplaces` — plugin marketplace sources - where the plugin content above is fetched from

- **status** `not-applicable` · **action** `retire` · **scope** `session`
- **source** `D:\Claude code\.claude\plugins\known_marketplaces.json` (present, 545 B)
- **evidence it is live** — known_marketplaces.json registers two github sources - anthropics/skills and anthropics/claude-plugins-official - both lastUpdated 2026-10-01; their clones sit under plugins/marketplaces/{anthropic-agent-skills,claude-plugins-official}. The four plugin directories beside them (commit-commands, content-creator, security-guidance) are not in installed_plugins.json
- **target** — nothing - marketplace fetching is a Claude Code install-time feature; the two things it installed here are inventoried on their own rows
- **smoke test** — n/a (nothing ported)

### `plugin-security-guidance` — security-guidance plugin - installed, never enabled

- **status** `not-applicable` · **action** `retire` · **scope** `session`
- **source** `D:\Claude code\.claude\plugins\security-guidance` (present, 14 files)
- **evidence it is live** — Present with .claude-plugin/plugin.json (v2.0.0) and hooks/hooks.json registering four phases - SessionStart, UserPromptSubmit, PostToolUse, Stop - over 10 python helpers plus sg-python.sh. It is NOT in settings.json enabledPlugins, which lists only document-skills, so it is installed and inert here
- **target** — nothing - a hook that injects security reminders into every turn would land in cyx's outbound text, which has no filter to strip it any more
- **smoke test** — n/a (nothing ported)

### `settings-hooks-commit-gate` — settings.json's other hooks - PreToolUse commit gate and the Stop beep

- **status** `not-applicable` · **action** `retire` · **scope** `session`
- **source** `D:\Claude code\.claude\settings.json` (present, 2544 B)
- **evidence it is live** — settings.json hooks has two phases. PreToolUse on matcher 'Bash(git commit*)' with a prompt-type hook that blocks the commit until /simplify has run this turn; Stop on matcher '' with two command hooks - beep.ps1, and the coding-journal hook inventoried separately above
- **target** — nothing - both are affordances for lzt's own interactive dev sessions, and cyx has no commit loop to gate and no desk to beep at
- **smoke test** — n/a (nothing ported)

### `slash-commands` — slash commands - ~/.claude/commands does not exist; the only commands here come from a plugin

- **status** `not-applicable` · **action** `retire` · **scope** `session`
- **source** `D:\Claude code\.claude\commands` (**missing**)
- **evidence it is live** — ~/.claude/commands/ is absent - verified by listing the directory, so this row's fingerprint is a recorded 'missing'. The only command .md files in the workspace are the three inside plugins/commit-commands, inventoried on their own row. The other thing Claude Code exposes as a slash command is ~/.claude/skills/*/SKILL.md, covered by the skill rows
- **target** — nothing to port - the absence is the finding
- **smoke test** — n/a (nothing ported)

### `start-stop-scripts` — start.bat / stop.bat / status.js / desktop shortcuts - the operator surface

- **status** `inventoried` · **action** `replace` · **scope** `runtime`
- **source** `D:\Claude code\cyx-chat\start.bat` (present, 11155 B)
- **evidence it is live** — CLAUDE.md 启停 table; desktop shortcuts cyx-start.lnk / cyx-stop.lnk
- **target** — a Hermes-profile start/stop pair; the old pair stays as the rollback path until M5 completes
- **smoke test** — stop then start leaves exactly one gateway process and the profile marked served
- **depends on** — `llbot-bridge`, `filter-gate`, `watch-supervisor`

## Blocked, and why

Each of these needs something outside the codebase — a live account, a live platform, a physical device, or a decision only lzt can make. They are not failures; they are the part of the migration that cannot be finished alone.

- **`lzt-binding`** — The openid in state.db comes from a session started 2026-10-01 before any cyx work; it has not been confirmed to be lzt. Confirming it requires the bot to be online and lzt to send a message - an external condition.
- **`hook-coding-journal`** — This is the sharpest casualty of the move and it would have been lost silently. Both of its inputs are Claude Code artifacts: a transcript with origin.kind/promptSource, and the filter.js timestamp prefix. Neither exists under Hermes. Its cyx-side half is a live feature lzt specified two days ago, so it must be re-pointed at the exporter's records, not dropped - but where that runs and how the [日期 周X 时间] rule is re-expressed are undecided. Note the rule is the cyx-transcript-human-message-detection lesson in code: filtering on promptSource alone over-collects by 541 rows
- **`plugin-document-skills`** — Whether Hermes can load a Claude plugin bundle is not verified; the route that certainly works is mounting the cached skills/ as external dirs. And which of the 19 the cyx profile wants is a design decision - cyx already reaches docx/xlsx/pptx through the cyx-docs skill's own toolchain
- **`skills-global-effective`** — Hermes loads project skills only when the root is in skills.trusted_project_dirs, and create never lands in external_dirs. Which of the 53 are actually wanted in the cyx profile is a design decision that has not been made.
- **`mcp-computer-use-windows`** — Whether cyx should hold desktop-control capability at all is a user decision (red line: system-level destruction). Not defaulted on.
- **`face-map`** — The official bot API's face id space differs from OneBot's. Re-deriving it requires live sends - an external condition.
- **`sensing-android`** — Requires the phone, the band worn, and Tailscale up - physical conditions not available to the implementer.
- **`sensing-forwarder`** — Holds a live Xiaomi account session; re-authenticating is an external condition.
