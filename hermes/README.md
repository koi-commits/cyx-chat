# cyx on Hermes

Migration of cyx out of the Claude Code pipeline (cc-connect / filter.js / LLBot /
watch.js / distill.js) and into the Hermes QQ-bot runtime that is already
connected. Spec: `D:\Claude code\.scratch\cyx-hermes-migration\spec.md` (the
`.scratch/` tree lives at the workspace root, not inside `cyx-chat/`, and is not
under version control — so nothing in this directory can link to it relatively).

**Nothing here is wired into production.** The live path is still the old one.
The spec is explicit that delivery of this work is not authorization to cut over:

> 本规格的交付不代表用户已授权立即切换生产。

So these files are preparation: tools that describe the current system, a reader
and exporter that can replace `watch.js`, and the reports that back them.

## Layout

| Path | What it is |
|---|---|
| `history_reader.py` | Read-only access to Hermes' `state.db` (`mode=ro` + `PRAGMA query_only`) |
| `exporter.py` | Session store → conversation records + append to the memory log |
| `tools/collect_runtime_facts.py` | M0 — pins the running instance (version, commit, paths, config) |
| `tools/capability_inventory.py` | M0 — every capability to port/replace/reuse/retire, with evidence |
| `tools/baseline_hashes.py` | M0 — persona/memory/skill hash manifest; `--verify` re-checks |
| `tools/redact_config.py` | M0 — redacted config snapshot, default-deny on `.env` |
| `tools/dump_schema.py` | Dumps the live `state.db` schema to `reports/state-schema.txt` |
| `tools/dryrun_exporter.py` | Runs the exporter against the real store into a temp log |
| `tools/oneoff_probe_messages.py` | One-off shape probe; kept for provenance of its output |
| `reports/` | M0 deliverables + evidence dumps (see `reports/M0-report.md`) |
| `tests/` | `python -m unittest discover -s hermes/tests -t hermes` from `cyx-chat/` |

## Running the tests

```
cd "D:/Claude code/cyx-chat"
python -m unittest discover -s hermes/tests -t hermes -v
```

The suite is standard-library only. Two tests reach outside the repo and **skip**
rather than pass when they cannot run:

- `test_obligation_id_pin` reads `gateway/delivery_ledger.py` to pin the mirrored
  hash formula against the original. It looks in the **live install**
  (`%LOCALAPPDATA%\hermes\hermes-agent`) first, because that is the tree that
  actually runs, and keeps the `D:\Hermes` checkout as a fallback and a second
  witness; when both are present it cross-checks them.
- `TestLiveDatabaseAgreement` needs the live `state.db` to check that the mirrored
  formula explains a real ledger row.
- `test_exporter.TestInjectedRowsAreNotLzt` pins the "who counts as the person"
  rule to Hermes' own source (`hermes_state_search.py`), so it skips if neither
  Hermes tree is on this machine.

A skip is visible; a silent pass would not be.

## Three things this migration deliberately does not do

The first two come from failures in the old runtime (see
`reports/baseline-cases.md`, A05/A07); the third from spec §7.3/§9.4:

1. **Delivery is never inferred.** If the ledger has no row for a reply, its
   state is `unknown` — not `delivered`. Text that was generated and then failed
   to send must not become something the two of you "talked about".
2. **Delivery state never enters the conversation log.** The log records what was
   said. Delivery resolves later, and an append-only file cannot take a claim
   back. State lives in the structured records only.
3. **An injected prompt is never attributed to lzt.** A proactive care message
   arrives as `role='user'`, which by role alone is indistinguishable from lzt
   typing. `exporter.human_visible` applies Hermes' own rule instead
   (`hermes_state_search.py:788`, `agent/context_compressor.py:4368`) and such a
   row is dropped and counted. It is *not* labelled `origin='physio_delivery'`:
   nothing on the row says it came from the physio path, and a confident label on
   an unobserved shape is the failure this migration exists to avoid.

The log's clock is likewise not this machine's: `exporter.CST` fixes it to
+08:00, because `watch.js` stamps `Asia/Shanghai` hardcoded and a mixed-clock log
splits one evening into two days for distill.
