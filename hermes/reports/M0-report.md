# M0 — lock the running instance and the migration inventory

**Migration window opened:** 2026-10-02
**Old spec superseded:** `../cyx-qqbot-bridge/spec.md` (kept as history, not deleted)

## Deliverables

| Deliverable | File | State |
|---|---|---|
| Runtime facts | `runtime-facts.json` + `tools/collect_runtime_facts.py` | done, reproducible |
| Capability inventory | `capability-inventory.json` / `.md` + `tools/capability_inventory.py` | done — 61 entries, every source fingerprinted (spec §8.1's Claude-side surface closed: plugins, `.claude.json` MCP, settings hooks, slash commands, custom agents) |
| Persona / memory / skill hash manifest | `baseline-hashes.json` + `tools/baseline_hashes.py --verify` | done — 586 files, 12 classes; both the CHANGED and MISSING branches mutation-tested |
| Redacted config snapshot | `config-snapshot.redacted.md` + `tools/redact_config.py` | done — 9 secret values withheld, leak self-check passes |
| Baseline cases | `baseline-cases.md` | done — A01–A22 with layer and today's behaviour |
| Migration date | this file | 2026-10-02 |

Every tool is read-only against the system and idempotent. None of them writes
outside `hermes/reports/`.

## Verified facts

- **Hermes home** `C:\Users\ko'i\AppData\Local\hermes`; install root
  `…\hermes-agent`; bundled Python 3.14.7.
- **Gateway** pid 52992 alive at collection; `code_sha a3b56cac95…`, `code_version 0.21.5`,
  CLI banner `Hermes Agent v0.21.5+5343.ga3b56ca (2026.9.24) · upstream a3b56cac`.
  The source tree `D:\Hermes` is clean and at the same commit — the running code
  and the code we read are the same code.
- **Model** deepseek-flash via provider deepseek, base `https://api.deepseek.com/v1`,
  credential from `DEEPSEEK_API_KEY`.
- **QQ platform** all five settings present in `.env`; `QQ_ALLOW_ALL_USERS=false`.
- **Memory root ambiguity resolved.** `C:\Users\ko'i\.claude` is a **junction** onto
  `D:\Claude code\.claude`, and the memory directory under it is a real directory.
  The C: and D: spellings are one copy, not two. There is nothing to merge and no
  risk of one overwriting the other.
- **Profile** `default` only; `served_profiles: ["default"]`. No `cyx` profile exists.

## Two findings that change the operating picture

### 1. The QQ bot has been offline since 06:16:46 on 2026-10-02, and it died silently

The adapter rode out the hourly `4009` session timeouts normally until 04:34:31.
After that every reconnect failed at the gateway-URL step, then at the token
step, burning attempts 1→100, and terminated at **06:16:46 with
`Max reconnect attempts reached`**. `gateway_state.json` records the platform as
`disconnected` with `needs_attention: false` — the failure is invisible to anyone
who is not reading the log.

It is **not** a credential problem and **not** Clash:

- A direct call to `https://bots.qq.com/app/getAppAccessToken` returns HTTP 200
  with a valid `access_token` now.
- Clash Verge's `verge-mihomo` is running and LISTENING on `127.0.0.1:7897`.

So it was a transient network failure that the adapter had no budget left to
survive. **This is exactly the silent-failure class the migration exists to
escape**, and it is a first-order argument for the change rather than an
obstacle to it. Recovery requires restarting the gateway — deliberately not done
here, because the spec says the deliverable of this work is not authorization to
touch production.

### 2. The legacy pipeline is already stopped

Nothing is listening on :3001, :3002, :3003, :8090 or :15801. `physio-now.json`
was last written 2026-09-29 22:22. cyx is silent on every channel right now.

The practical consequence for M5: the "stop the old pipeline" half has already
happened, but **without a recorded watermark** — we do not know from the code
when it stopped or whether anything was in flight. Spec §14 requires four
anchors at cutover (old log tail position, index backup version, new session
range, exporter cursor). The old-log-tail anchor can still be captured from the
files themselves; the others must be established fresh.

## Blocked, and why

Eight inventory entries are marked `blocked`. Every one needs something outside
the codebase:

| Entry | Needs |
|---|---|
| `lzt-binding` | The bot online **and** lzt sending a message, to confirm the openid in `state.db` is really lzt |
| `hook-coding-journal` | A decision on where the ported journal runs, and how its date-prefix rule is re-expressed once filter.js no longer stamps one — see M3/08 |
| `plugin-document-skills` | A decision on which of the 19 document skills cyx wants, mounted as `skills.external_dirs` |
| `skills-global-effective` | A decision about which of the 53 global skills cyx should hold (Hermes only loads project skills from `trusted_project_dirs`) |
| `mcp-computer-use-windows` | A decision about whether cyx may hold desktop control at all |
| `face-map` | Live sends — the official bot API's face-id space differs from OneBot's |
| `sensing-android` | The phone, the band worn, Tailscale up |
| `sensing-forwarder` | A live Xiaomi account session |

## Correction to a claim the spec carried

The spec (and the Hermes docs summary) said an oversized system-prompt section
truncates or raises. It does neither: `plugins_dispatch.py` **skips the section
with a warning**. Relatedly, the 500-character truncation applies only to the
file-based `gateway/hooks.py` payloads, not to plugin hooks. Both matter because
A05 and the archiving design depend on them.

## Verification performed

- `baseline_hashes.py --verify` → `OK: all 586 hashed files unchanged`.
- Mutation-tested both failure branches by corrupting the manifest: a bad hash
  produced `CHANGED: …cyx-environment.md 2839 -> 2839 bytes` (exit 1, and note
  the *size did not change* — only the hash caught it), and a renamed path
  produced `MISSING: …` (exit 1). The verifier is not vacuous.
- `capability_inventory.py` fingerprints every source; 59 of 61 resolve on disk.
  The two that do not are declared-only by design: `lzt-binding` (no file to point
  at) and `slash-commands` (`~/.claude/commands/` does not exist — the absence is
  the finding, and it is recorded as such rather than omitted).
- `redact_config.py` re-scans its own output for every secret it saw and refuses
  to write on a hit; it wrote. An independent re-read of `.env` found only
  2–3 character numeric values ("300", "1800") coinciding with unrelated numbers
  elsewhere in the document — not leaks.

## What M0 does *not* authorize

Per spec §1: this deliverable is **not** authorization to switch production.
Stopping the old pipeline, transferring the bot's ownership, real test sends from
QQ, and granting this machine's operational permissions all belong to a window
lzt names. Everything below M1 continues in isolation.
