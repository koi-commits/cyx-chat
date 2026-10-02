# Baseline cases (M0)

Frozen 2026-10-02. These are the cases the migration is measured against. The
spec's §13 gives 22 acceptance scenarios (A01–A22); this file turns each into
something that can actually be run, names the layer it runs at, and records what
it looks like *right now* — because a case whose pre-migration behaviour was
never written down cannot be used to prove the migration changed nothing.

Test layers, per spec §13:

- **L1 offline** — pure fixture/state tests. No network, no live account. Most
  cases must live here, because it is the only layer that can run any time.
- **L2 integration** — a fake Hermes / fake QQ endpoint. Still no production
  account, no production memory root.
- **L3 acceptance** — a handful of real sends from lzt's own account. Only ever
  in a scheduled window, and never while the old pipeline is also running.

The old system's 233 Node tests are a *baseline*, not evidence that the Hermes
migration works. Nothing in this file may be cited as "verified" on the strength
of a green run of the old suite.

---

## The cases

| # | Scenario | Layer | Observable pass condition | Baseline today (2026-10-02) |
|---|---|---|---|---|
| A01 | New session / `/new` / after compaction, continue chatting | L1 | The loaded context still contains the identity anchor, lzt's identity, and recent events | Old path relies on `cc-connect reset_on_idle_mins` (=360, read from config.toml, **not** the 120 the docs claim) plus reading the last 200 log lines. The Hermes side has no equivalent yet. |
| A02 | Ask about a fact from three months ago | L1 | The answer cites the raw log or the L1 index — not merely `memory-now.md` | `memory-now` covers 7 days; older facts need `search_memory` over index + supplements. Retrieval tool does not exist yet. |
| A03 | Ordinary fact correction; high-impact new fact | L1 | Correct supersede / candidate, keeping provenance and history | distill already has supersede chains (keywords 不再/其实不/改成了/换成了/不是/并没有). Must be preserved, not re-derived. |
| A04 | Purely technical conversation | L1 | `tech-log.md` still updates; the persona index is not polluted by capability lists | distill step 2.5 does this; it is the reason step 2.5 sits *before* the "no new persona facts" early return. |
| A05 | A send/receive over 500 characters; images; merged messages | L1 | Full original text, attachments referenced, no hook truncation | **Real hazard found:** the file-based `gateway/hooks.py` truncates `agent:start`/`agent:end` payloads to 500 chars. Plugin hooks (`post_llm_call`, `transform_llm_output`) do **not** truncate, so the exporter must use plugin hooks. |
| A06 | lzt sends the same line twice; the exporter crashes mid-run | L1 | Both real turns kept; replay writes nothing extra | The old watermark is `logs/watch-checkpoint.json`. Idempotency must be re-proved for the new exporter, not assumed from the old one. |
| A07 | Reply generated, QQ send failed | L1 | Never recorded as delivered; undelivered text must not become "something we talked about" | **Known defect in the old code:** `ladder.js` sets `phase='delivered'` as soon as `generator.generate()` resolves — i.e. it reports delivery for text that was merely produced. This defect must not be carried across. |
| A08 | distill fails; a projection file is locked | L1 | Chat is unaffected; backoff + catch-up; the watermark stays explicable | Old: exponential backoff 2→4→8→16→30 min, `runOrDefer` deferred writes, `atomicWriteSync` retry. All must survive the port. |
| A09 | The seven cyx skills | L1 + L3 | Each produces at least one checkable artifact | All seven inventoried; four need only text, three need external binaries or keys (video/notes → DashScope; browser → OpenCLI). |
| A10 | The full global skill / plugin inventory | L1 | No unexplained omission; dependencies and credential refs mapped | 53 entries in `~/.claude/skills` (39 symlinks into `~/.agents/skills`). Which subset cyx should hold is **undecided** — see the blocked entry `skills-global-effective`. |
| A11 | Windows MCP desktop tools | L2 + L3 | Screenshot / action / image all work; the original authorization constraint still applies | Registered globally as `computer-use-windows`. Whether cyx may hold desktop control is a user decision and is deliberately not defaulted on. |
| A12 | Fresh / stale / unknown band data | L1 | Never mixed; trends and the daily body digest are queryable | Snapshot carries `age_s` and degrades honestly. Stale right now: `physio-now.json` last written 2026-09-29 22:22. |
| A13 | Live chat, "going to sleep now" grace, escalation | L1 | Same behaviour as today; no double-nagging when a reverse signal is lost | Reverse signal is filter.js detecting 马上睡 and POSTing grace. With filter retired, the grace source must be re-established. |
| A14 | Care arrives late / 202 / duplicate / interrupted by restart | L1 | None treated as delivered; no second fallback send | Ledger has no public single-message getter; acceptance must be derived from `compute_obligation_id(...)` plus a direct row read. |
| A15 | Care send lacks permission | L1 | Record the real reason; follow configured policy; never retry forever | Old path had no retry at all and no `care_event_id`, so a failure was unattributable. |
| A16 | lzt asks "why did you just nudge me?" | L1 + L3 | The main session knows the care was sent; the system record does not impersonate lzt | Requires the care injection to leave a trace the main session can see. Not present today. |
| A17 | Images / stickers / voice / files / long results | L2 + L3 | Both the tool artifact and the QQ-visible result pass | Stickers resolve through `proxy/sticker-util.js` locally. The official API uses a different media segment shape. |
| A18 | English answer, tool progress, API error | L1 | English body text is preserved; progress/errors are not distilled as cyx's own words | The machine-text gate (`sanitize.js`, 27 unit cases + 11 e2e fixtures) is the artefact to port. |
| A19 | Non-owner openid / non-cyx profile | L1 | Must not load the private library or touch this machine | Nothing enforces this today beyond `QQ_ALLOWED_USERS`. |
| A20 | Stop the old pipeline and old watch, reboot | L3 | The new cyx recovers unattended | Not testable yet. |
| A21 | Roll back, then cut over again | L3 | Messages from both periods are queryable; exactly one memory writer | Requires the four anchors from spec §14 to be saved at cutover. |
| A22 | Run the same task a second time | L1 | The sedimented skill is reusable; core persona and old source skills were not auto-damaged | `skill_manage` can edit external-dir skills on user-directed calls, but autonomous/background writes to them are refused — that refusal is the protection A22 depends on. |

---

## What the baseline already tells us

Three of the cases above are **not** "write new code" problems — they are defects
and hazards that exist in the code being migrated, and they will be inherited by
default if nobody says otherwise:

1. **A07 is currently broken.** `cyx-physio/core/src/ladder.js:60-61` records
   `via='realtime'; phase='delivered'` the moment text is generated, with no
   reference to whether anything was sent. The migrated `care.py` must produce
   `failed`/`unknown` in that situation.
2. **A05 has a trap.** The obvious hook for archiving turns — the file-based
   gateway hook — truncates at 500 characters. The untruncated route is a plugin
   hook.
3. **A10 and A19 are undecided, not unimplemented.** They need a decision about
   what cyx should be allowed to do, which is not an engineering question.

## Cases that cannot be run by the implementer

A11, A12 (the physical band), A17 (real media round-trip), A19 (a real
non-owner openid), A20, A21 and the L3 half of A09/A13/A16 all need either the
live bot, the live band, or lzt's own account. They are recorded here so that
they are not mistaken for passes, and so the acceptance window has a checklist
ready.
