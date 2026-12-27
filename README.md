# AGY Dream (`agy-dream`)

Zero-dependency sleep-time memory consolidation for **Google Antigravity** workspaces (Ubuntu CLI `agy`, Windows IDE/App, and Windows + Ubuntu WSL).

Synthesizes proven mechanisms from *Sleep-time Compute* (`arXiv:2504.13171`), Anthropic Managed Agents Dreams, Claude Code `autoDream`, and `ce-compound` cheapest-durable-form discipline into pure Node.js ESM (`>= 20`) with **zero external runtimes** (no Python, no pip, no database, no custom `agents/*.md` 4x quota overhead).

## Install & Update

No manual `git clone` required. Re-running `agy plugin install` atomically updates to the latest commit while preserving your `enabled/disabled` state.

### Ubuntu CLI (`agy`) and Ubuntu WSL

```bash
agy plugin install https://github.com/rager306/agy-dream
```

### Windows (PowerShell — Antigravity CLI, App & IDE)

```powershell
agy plugin install https://github.com/rager306/agy-dream
```

> **Windows IDE + Remote-WSL note:** Windows (`%USERPROFILE%\.gemini\config\plugins\`) and Ubuntu WSL (`~/.gemini/config/plugins/`) have separate home directories. Run `agy plugin install` independently inside each OS boundary; never symlink plugins across `/mnt/c/`.

## Architecture

### Two-Tier Split
1. **Tier 1 — Mechanical Drift Audit & Redacted Delta (`$0`, Node ESM):**
   - `Stop` hook appends `{ conversationId, transcriptPath, lastSeenAt }` to workspace-scoped `sessions.jsonl` (lock-free `O_APPEND`, `<3 ms`), skipping subagents, unsafe OS/home roots, and Windows WSL UNC paths.
   - Composite gate funnel (Letta-style): triggers detached worker (`dream-audit.mjs --worker`) when `(newStops >= 30) OR (newCheckpoints >= 2) OR (uniqueCids >= 5 AND elapsed >= 24h)` subject to `10 min` scan throttle and `.consolidate-lock` PID + monotonic generation CAS lock (Fence-Before-Respawn: stale reclaimed workers abort before writing or removing the newer holder's lock). Note upstream `#2739`: native `/swarm` workers skip plugin `Stop` hooks (expected, since `agy-dream` intentionally runs on root sessions only).
   - Extracts incremental high-signal turns from Antigravity `transcript.jsonl` (bounded to a `4 MiB` trailing read window per session for `agy >= 1.5.15` unlimited history retention, preferring compact sibling `transcript.jsonl` over `transcript_full.jsonl` when present, pruning vanished worktree transcripts, redacting secrets before truncation, stripping compaction preamble boilerplate, and classifying recurring user prohibitions as `negative_constraint` plus compaction `checkpoint` summaries) into standard `delta-latest.jsonl` (`{ role, content, ts, citation: "<cid>:<step>" }`).
   - Runs 6 deterministic live-repo checks (7 finding types): dead local links (ignoring inline code and non-file URI schemes), unanchored relative dates, normalized Jaccard duplicates, read-only policy duplicates & polarity conflicts (`policy-duplicate`, `policy-conflict`), `MEMORY.md` size cap (`<= 200 lines / 25 KB`), and `docs/solutions/*.md` frontmatter hygiene (exempting `README.md`/`MEMORY.md` indexes).
2. **Tier 2 — On-Demand `/dream` Semantic Consolidation (`1x` AGY quota):**
   - `SessionStart` surfaces a concise `injectSteps` hint once per unread actionable digest and optionally appends bounded (`<= 600 B`, `<= 3` items) zero-MCP path-matched recall pointers from `docs/solutions/*.md`, `docs/adr/*.md`, and `<docs_root>/solutions/*.md` (auto-discovered from `.compound-engineering/config.yaml`) matching dirty git files.
   - `dream-report.md` surfaces `Candidate Negative Constraints (Invariant Bridge)` for manual promotion into `## Invariants` in `AGENTS.md` or `.agy-invariants.md` (automatically preserved across compactions by `agy-workflow-hygiene`).
   - Invoking `/dream` runs the 4-phase consolidation (`Orient -> Gather -> Consolidate -> Prune & Stage`) in a fresh built-in `research`/`self` subagent (or inline in standalone IDE) over the compact digest and delta.
   - `dream-audit.mjs apply` enforces authority separation (`AGENTS.md`, `CODING_STANDARDS.md`, `REVIEW.md`, `CLAUDE.md` are `audit-only`), canonical realpath & symlink rejection, SHA-256 optimistic concurrency, bounded shrink (`<= 50%`), tombstone non-resurrection, bounded backups (`maxBackupsRetained: 20`) under `PLUGIN_DATA`, and 1-command `restore`.

## Persistence Layout (`PLUGIN_DATA/<ws-hash>/`)

- **JSONL (bounded append/stream):** `sessions.jsonl` (`maxSessionsRetained: 50`), `delta-latest.jsonl` (`maxDeltaLines: 240`), `runs.jsonl` (`maxRunsRetained: 200`), `tombstones.jsonl`
- **JSON (atomic snapshot):** `dream-digest.json`, `cursor.json`
- **Markdown / Lock / Backups:** `dream-report.md`, `.consolidate-lock`, `.last-consolidated`, `backups/<backupId>/` (`maxBackupsRetained: 20`)

## Configuration (`.agents/dream.json` or Env)

| Variable | Default | Purpose |
| --- | --- | --- |
| `AGY_DREAM_AUTO` | `1` | Set to `0` / `false` / `off` to disable detached `Stop` auto-audit |
| `AGY_DREAM_RECALL` | `1` | Set to `0` / `false` / `off` to disable zero-MCP path-matched `SessionStart` recall |
| `AGY_DREAM_MIN_HOURS` | `24` | Minimum hours between normal multi-session background audits |
| `AGY_DREAM_MIN_SESSIONS` | `5` | Minimum distinct new workspace sessions required for the multi-session trigger |
| `AGY_DREAM_MIN_STOPS` | `30` | New `Stop` turns since last consolidation that trigger background audit (even inside a single long session) |
| `AGY_DREAM_MIN_CHECKPOINTS` | `2` | New compaction `CHECKPOINT` events since last consolidation that trigger background audit |
| `AGY_DREAM_DECISION_TRIAGE` | `0` (`off`) | Opt-in: set to `1` / `on` / `true` (or configure `~/.gemini/config/decision.json`, requires `GEMINI_API_KEY` in env or via optional `"apiKeyEnvFile"`) to run 1 batched 4-question `gemini-decision-2` sleep triage pass (`learn`, `neg`, `tier`, `salience`) + pairwise `docs/solutions/` contradiction check inside the detached worker (fails open on error) |
| `AGY_DREAM_DECISION_MODEL` | `gemini-decision-2` | Override Google Decisions API model for sleep triage and semantic recall |
| `AGY_DREAM_DECISION_CONTRADICTION` | `1` | Set to `0` to disable pairwise `docs/solutions/` contradiction/supersession check during Decision 2 sleep triage |
| `AGY_DREAM_RECALL_RERANK` | `0` (`off`) | Opt-in: set to `1` / `on` (or `dreamTriage.recallRerank: true` in `decision.json`) to semantically re-rank `SessionStart` recall candidates via `gemini-decision-2` (`<= 1.5s` timeout, fails open) |
| `AGY_DREAM_DECISION_LEARN_THRESHOLD` | `0.6` | Minimum `noul` probability for a record to surface under `High-Signal Learnings` |
| `AGY_DREAM_DECISION_NEG_THRESHOLD` | `0.5` | Minimum `noul` probability to confirm/promote a `negative_constraint` |
| `AGY_DREAM_MEMORY` | `MEMORY.md`, `.agents/memory`, `docs/solutions` | Custom mutable target path(s), separated by OS path delimiter |
| `AGY_DREAM_2BRAIN` | `1` | Set to `0` / `false` / `off` to disable `2brain wakeup --dirty-paths` and `2brain sleep` delegation on `.2brain/repo.yaml` repositories |
| `AGY_DREAM_2BRAIN_BIN` | `2brain` | Override the `2brain` binary path used for delegated wakeup recall and sleep handoff |
| `AGY_DREAM_DATA_DIR` | `PLUGIN_DATA` or derived app data dir | Override writable workspace state directory |

Additional retention and audit thresholds (`maxBackupsRetained`, `maxRunsRetained`, `maxSessionsRetained`, `maxDeltaLines`, `checkpointMaxChars`, `toolErrorMaxChars`, `extractCheckpoints`, `extractNegativeConstraints`, `recallOnSessionStart`, `recallMaxItems`, `recallMaxBytes`, `auditPolicyDuplicates`, `jaccardThreshold`, `maxIndexLines`, `maxIndexBytes`, `maxShrinkRatio`, `targets`) are configurable in `.agents/dream.json`.

## CLI Commands

```sh
node scripts/dream-audit.mjs audit --workspace . --json
node scripts/dream-audit.mjs status --workspace . --json
node scripts/dream-audit.mjs ingest <path/to/transcript.jsonl> --workspace .
node scripts/dream-audit.mjs export --format jsonl --workspace .
node scripts/dream-audit.mjs sleep --mode staged --strict-grounding --workspace .
node scripts/dream-audit.mjs apply --plan <plan.json> --workspace . --json
node scripts/dream-audit.mjs restore latest --workspace . --json
node scripts/dream-audit.mjs tombstone <id-or-sha256> --reason "keep" --workspace .
node scripts/dream-audit.mjs tombstone --text "- Deprecated bullet" --reason "forgotten" --workspace .
```

## Development & Verification

```bash
biome ci --error-on-warnings .
node --test tests/*.test.mjs
agy plugin validate .
# On agy >= 1.5, you can also fail on warnings with:
# agy plugin validate . --strict
```
