# Changelog

All notable changes to `agy-dream` are documented in this file.

## [1.11.2] - 2026-12-31

### Fixed
- **Eliminated `Stop` hook 3s timeouts under load (`hooks.json`, `scripts/dream-hook.mjs`):** Raised `hooks.json` `SessionStart` (`5s -> 10s`) and `Stop` (`3s -> 10s`) timeouts while keeping internal JS watchdogs at `4.5s` / `4.0s`, and skipped `Stop` recording early when Antigravity explicitly sets `payload.fullyIdle === false`.

## [1.11.1] - 2026-12-30

### Fixed
- **Decision 2 cascade telemetry & redaction parity (`scripts/dream-decision.mjs`, `scripts/dream-policy.mjs`):** Logged resolved `res.model` and `fallbackFrom` in `checkSolutionContradictions` and `rerankSessionRecallCandidates`, aligned `timeoutMs` lower bound (`300..30000`), and added `AKIA`/`ASIA`, URL credentials, and `TYPESAFE_API_KEY` redaction.
- **Lock-aware `sessions.jsonl` compaction (`scripts/dream-hook.mjs`):** Skipped `maybeCompactSessionsFile` under `auto: false` when `.consolidate-lock` is held to eliminate compaction races with active workers.
- **Biome VCS ignore (`biome.json`):** Enabled `vcs.useIgnoreFile: true` and `!!**/.repowise`.

## [1.11.0] - 2026-12-27

### Added
- **Authoritative `2brain` delegation (`scripts/dream-2brain.mjs`, `ADR-0015` / `spec/04`):**
  - Detects `2brain`-managed workspaces via symlink-safe, confined `.2brain/repo.yaml` inspection (`detect2brainRepo`), surfaced in `dream-audit.mjs status --json` and `SessionStart` digest hints.
  - Enforces single-writer authority in `applyChanges` (`E_2BRAIN_MANAGED`): refuses direct writes into `.2brain/` and `2brain`-managed `memory_root` directories.
  - Delegates `SessionStart` path-matched recall to `2brain wakeup <ws> --repo <id> --dirty-paths ... --json` with fail-open fallback to local `docs/solutions/` + `docs/adr/` scanning when `2brain` is absent or returns no hits (`AGY_DREAM_2BRAIN=0` to disable, `AGY_DREAM_2BRAIN_BIN` to override).
  - Adds `node scripts/dream-audit.mjs sleep [--mode dry-run|staged] [--strict-grounding]` (`handoffTo2brainSleep`) exporting `agy-dream.export/v1` JSONL directly to `2brain sleep run --mode staged --delta ... --json` with fail-closed mode validation.

## [1.10.0] - 2026-12-25

### Added
- **Fence-Before-Respawn monotonic generation CAS on consolidation locks (`scripts/dream-runtime.mjs`, `scripts/dream-ops.mjs`):** `.consolidate-lock` now records `${pid}:${generation}` backed by a monotonic `.consolidate-gen` counter and `verifyLockOwnership()`. Stale reclaimed workers detect fencing mismatches (`skipped_fenced` / `fenced_out`) before persisting artifacts, touching `.last-consolidated`, or deleting a newer worker's lock.
- **Bounded incremental transcript window (`scripts/dream-extract.mjs`):** Caps per-session incremental reads to `MAX_INCREMENTAL_READ_BYTES` (`4 MiB`, overridable via `maxIncrementalReadBytes`), seeking cleanly to a trailing newline boundary so giant transcripts under `agy >= 1.5.15` unlimited retention never stall workers.
- **`agy 1.6.x` runtime notes (`skills/dream/SKILL.md`, `README.md`):** Documented `1.6.0` non-interactive subagents and `#2739` (`/swarm` plugin `Stop` isolation).

## [1.9.2] - 2026-12-20

### Changed
- **Modular decomposition of `scripts/dream-lib.mjs` and `scripts/dream-hook.mjs`:** Split the 997-line shared library into `scripts/dream-runtime.mjs` and `scripts/dream-policy.mjs` (preserving all 31 re-exported symbols on `scripts/dream-lib.mjs`), and extracted `SessionStart` path-matched/semantic recall into `scripts/dream-recall.mjs` (preserving all 9 exports and `hooks.json` behavior on `scripts/dream-hook.mjs`).

## [1.9.1] - 2026-12-20

### Changed
- **Modular decomposition of `scripts/dream-audit.mjs`:** Split the 1,666-line audit and consolidation engine into three focused zero-dependency ESM modules (`scripts/dream-paths.mjs`, `scripts/dream-drift.mjs`, `scripts/dream-ops.mjs`) with `scripts/dream-audit.mjs` retained as the thin CLI entrypoint and 100%-compatible barrel re-exporting all 13 public functions.

## [1.9.0] - 2026-12-19

### Added
- **Budgeted `SessionStart` recall card packing (`packRecallEntries` in `scripts/dream-hook.mjs`):** Packs matching `docs/solutions` and `docs/adr` notes cleanly within `recallMaxBytes` and appends an accurate ` (+N more)` overflow footer whenever notes are omitted by either `recallMaxItems` or the UTF-8 byte budget.
- **Deterministic `when2call` prefilter (`shouldInvokeRecallRerank` in `scripts/dream-hook.mjs`):** Skips `gemini-decision-2` semantic recall reranking (`0ms / $0`) when exact `pathGlobs` hits already satisfy `recallMaxItems`, all dirty paths are trivial lock/asset/minified files, or every candidate note is already matched deterministically.
- **CLI `--strict-grounding` flag (`scripts/dream-audit.mjs`):** Exposes `--strict-grounding` on `dream-audit.mjs apply --plan <file>` to fail closed with `E_UNGROUNDED_CLAIMS` when literal numeric/port/mode claims are ungrounded.

## [1.8.0] - 2026-12-19

### Added
- **`gemini-decision-2 -> gemini-decision-1` cascade & spread-aware confidence escalation (`scripts/dream-decision.mjs`):** Automatically falls back to `gemini-decision-1` on HTTP `404`/`429` within remaining timeout headroom, and fail-safe keeps borderline records with low calibrated confidence (`confidence < 0.68`, `pLearn >= 0.42` or regex `pNeg >= 0.38`, recording `escalatedLowConfidence` in telemetry) so subtle decisions and constraints are not silently dropped.
- **Rejected Approaches extraction (`scripts/dream-extract.mjs`, `scripts/dream-audit.mjs`):** Extracts explicitly rejected/abandoned options with reasons (`role: "rejected_approach"`, bilingual EN+RU patterns) alongside adopted learnings and surfaces them under `## Rejected Approaches (Do Not Retry)` in `dream-report.md` and `dream-digest.json`.
- **Deterministic literal claim grounding (`verifyClaimGrounding` in `scripts/dream-audit.mjs`):** Verifies (with zero LLM calls) that numeric limits, durations, ports, and octal modes written by `applyChanges()` appear in either the prior file content or the recent redacted session delta, returning `groundingWarnings` (and failing closed with `E_UNGROUNDED_CLAIMS` when `strictGrounding: true`).

## [1.7.1] - 2026-12-18

### Added
- **Optional `apiKeyEnvFile` fallback in shared `decision.json` (`scripts/dream-lib.mjs`, `scripts/dream-decision.mjs`, `scripts/dream-audit.mjs`, `scripts/dream-hook.mjs`):** `loadSharedDecisionConfig()` and `resolveApiKey()` now honor an optional `"apiKeyEnvFile"` path (absolute or `~/...`, never repo-local or relative, safe no-eval parser) when `env[apiKeyEnv]` is unset in long-lived Herdr/IDE daemons, while keeping resolved `policy` objects completely secret-free.

## [1.7.0] - 2026-12-18

### Added
- **Shared `~/.gemini/config/decision.json` config loader (`scripts/dream-lib.mjs`):** `loadPolicy()` now reads non-secret Decision API settings from `~/.gemini/config/decision.json` (with `~/.omp/agent/decision.json` fallback) so CLI, Hub, and detached workers share opt-in `decisionTriage`, `model`, `apiKeyEnv`, and thresholds without shell-rc drift (refuses literal `apiKey` fields in JSON).
- **4-question batched `gemini-decision-2` sleep triage (`scripts/dream-decision.mjs`):** Switched default model to `gemini-decision-2` and expanded single-prefill triage from 2 `noul` checks to 4 typed questions per item (`learn` `noul`, `neg` `noul`, `tier` `choice` routing into `none|solution_doc|agent_rule|negative_constraint`, and spread-aware `salience` `score`), surfacing tier + salience in `dream-digest.json` and `dream-report.md`.
- **Pairwise solution contradiction/supersession check (`checkSolutionContradictions`):** Runs an opt-in `gemini-decision-2` batch inside the detached worker comparing new durable learnings against lexically overlapping `docs/solutions/*.md` notes and surfacing flagged conflicts/supersessions in `dream-report.md` (`AGY_DREAM_DECISION_CONTRADICTION=0` to disable).
- **Opt-in `SessionStart` semantic recall re-ranker (`AGY_DREAM_RECALL_RERANK=on` / `dreamTriage.recallRerank`):** Ranks `docs/solutions/` and `docs/adr/` candidates against dirty git paths via `gemini-decision-2` within a strict `1.5s` budget, failing open to deterministic path-matched recall on error or timeout.

## [1.6.0] - 2026-12-11

### Added
- **Opt-in `gemini-decision-1` sleep triage (`scripts/dream-decision.mjs`, `scripts/dream-audit.mjs`, `scripts/dream-lib.mjs`):** When explicitly enabled via `AGY_DREAM_DECISION_TRIAGE=on` (or `"decisionTriage": true` in `.agents/dream.json`) and `GEMINI_API_KEY` is present, the detached `Stop` worker and `/dream` CLI run a single zero-output-token `POST /v1beta/decisions` pass over already-redacted `delta-latest.jsonl` records while holding `.consolidate-lock`. Demotes regex false positives on `negative_constraint`, promotes missed multilingual standing constraints (e.g. non-English policy rules), records `durableLearnings` and triage telemetry in `dream-digest.json` / `dream-report.md`, and fails open cleanly to Tier-1 deterministic output on missing key, timeout, or API error.

## [1.5.0] - 2026-12-10

### Fixed
- **Composite Letta-style `Stop` trigger (`scripts/dream-hook.mjs`, `scripts/dream-lib.mjs`):** Replaced the `uniqueCids >= 5` deadlock on long-lived single-session Herdr workflows with a composite trigger: `(newStops >= 30) OR (newCheckpoints >= 2) OR (uniqueCids >= 5 AND elapsed >= 24h)` (configurable via `minStops`/`minCheckpoints` in `.agents/dream.json` and `AGY_DREAM_MIN_STOPS`/`AGY_DREAM_MIN_CHECKPOINTS`). Also updated `handleSessionStart` to surface unread digests carrying checkpoints or negative constraints even from single-session deltas.
- **Compact transcript preference & stale worktree pruning (`scripts/dream-lib.mjs`, `scripts/dream-extract.mjs`, `scripts/dream-audit.mjs`):** Automatically prefers sibling `transcript.jsonl` over multi-MB `transcript_full.jsonl` with source-aware cursor switching, and prunes vanished worktree transcript entries during `compactSessionsJsonl(..., { pruneMissing: true })`.
- **Compound Engineering `docs_root` recall (`scripts/dream-hook.mjs`, `scripts/dream-lib.mjs`):** `collectSessionRecall()` now safely parses repo-relative `docs_root` from `.compound-engineering/config.yaml` and includes `<docs_root>/solutions` and `<docs_root>/adr` alongside `docs/solutions` and `docs/adr`.

## [1.4.1] - 2026-12-08

### Fixed
- Recognized `source: "SYSTEM_SDK"` in `isSubagentTranscript()` (`scripts/dream-lib.mjs`) for `agy >= 1.5.25` subagent and `/swarm` worker transcripts.
- Guarded against concurrent file creation in `applyChanges()` (`scripts/dream-audit.mjs`): when a change explicitly specifies `expectedSha256: null` and the target file already exists on disk, `applyChanges` now refuses with `E_STALE_SOURCE`.

## [1.4.0] - 2026-12-07

### Added
- **Confidence-weighted recurring negative constraints:** `runDreamCycle` in `scripts/dream-audit.mjs` aggregates repeated `negative_constraint` observations with `seenCount`, deduplicated `citations` (up to 5), and bounded `confidence` (`0.5` -> `0.9`), sorting recurring constraints first in `dream-report.md`.

### Security & Hardening
- Removed workspace-relative `.agents/plugins/agy-dream` and `.` fallbacks from `hooks.json` inline ESM loaders to prevent untrusted workspace hook hijacking.
- Added `2 MiB` bounded stdin reads and an `unref()`'d Windows/POSIX watchdog in `scripts/dream-hook.mjs`.

## [1.3.0] - 2026-12-03

### Added
- Extended zero-MCP `SessionStart` path-matched recall in `scripts/dream-hook.mjs` to also surface matching architectural decision records under `docs/adr/*.md` (using YAML frontmatter or `# Heading` + filename slug tokens) within the same `<= 600 B` / `<= 3` items budget.

## [1.2.1] - 2026-12-01

### Fixed
- Stripped Antigravity's static `# Resuming from a compaction` preamble before truncating `CHECKPOINT` records in `scripts/dream-extract.mjs`, added configurable `checkpointMaxChars` (`600`), and emitted a single typed `negative_constraint` record per matching user turn without duplicating the `user` row.
- Wired parsed frontmatter `tags` matching into `collectSessionRecall` in `scripts/dream-hook.mjs`.
- Updated `README.md`, `skills/dream/SKILL.md`, and `CHANGELOG.md` to document v1.1.0–v1.2.1 capabilities.

## [1.2.0] - 2026-12-01

### Added
- Extracted compaction `checkpoint` summaries and recurring `negative_constraint` prohibitions in `scripts/dream-extract.mjs`, surfacing a `Candidate Negative Constraints (Invariant Bridge)` section in `dream-report.md` (cleared after `applyChanges`).
- Added zero-MCP path-matched `SessionStart` recall in `scripts/dream-hook.mjs` matching dirty git files (including renames) against `docs/solutions/*.md` frontmatter (`pathGlobs`, `module`, `tags`) within a bounded byte/time budget and Mirror evidence framing (`AGY_DREAM_RECALL=0` to disable).
- Added `resolveSharedSessionId` and 512-byte `isLikelyBinaryFile` helpers in `scripts/dream-lib.mjs`.

## [1.1.0] - 2026-12-01

### Added
- Read-only `policy-duplicate` and `policy-conflict` auditing on `audit-only` policy files, Mirror evidence framing, and `situation` / `pathGlobs` enrichment on `agy-dream.export/v1`.

### Fixed
- Scrubbed secrets before truncation (`truncateText(redactSecrets(...))`) and handled unclosed/truncated PEM blocks.
- Unified `resolveWorkspaceDataDir` across `PLUGIN_DATA` and `ANTIGRAVITY_APP_DATA_DIR/plugin_data/agy-dream`.
- Re-rendered `dream-report.md` after `applyChanges`.

## [1.0.2] - 2026-11-30

### Added
- Added dynamic `pluginVersion` (read from `plugin.json` via `readPluginVersion`) to `runs.jsonl`, `dream-digest.json`, `dream-report.md`, `status`, `export` metadata, and the `SessionStart` `[Dream agy-dream@<version>]` hint so logs always show which plugin version produced them.

## [1.0.1] - 2026-11-30

### Fixed
- Handled `EPIPE` gracefully on `process.stdout` in `scripts/dream-audit.mjs` so piping CLI output (`export | head`, `status | jq`, etc.) exits cleanly with status `0` instead of emitting an unhandled `EPIPE` stack trace.

## [1.0.0] - 2026-11-30

### Added
- Graduated `agy-dream` to standalone public repository `rager306/agy-dream` with Ubuntu + Windows GitHub Actions CI, MIT `LICENSE`, `.gitattributes`, `biome.json`, and 1-command `agy plugin install https://github.com/rager306/agy-dream`.
- Added declarative retention caps (`maxBackupsRetained: 20` and `maxRunsRetained: 200` in `DEFAULT_POLICY` / `.agents/dream.json`) to prune excess backup directories on `apply` and compact `runs.jsonl` inside the locked worker.
- Added stack-agnostic `export [--format jsonl|json|markdown] [--out <file>]` CLI subcommand (`schema: "agy-dream.export/v1"`) for piping redacted findings and session deltas into external knowledge-graph pipelines or CI tools.
- Documented exact cross-platform `<plugin-root>` locations in `skills/dream/SKILL.md`.

### Fixed
- Hardened symlink containment tests for non-privileged Windows CI runners (testing directory junctions on Windows plus graceful `EPERM` handling for file symlinks).

## [0.3.0] - 2026-11-30

### Fixed
- Fixed false-positive `tool_error` extraction on real Antigravity `transcript.jsonl` files: `dream-extract.mjs` now checks structured `status === "ERROR"` / `ev.error`, strips repeated `Created At`/`Completed At` headers, skips `read_file` `"Showing lines ..."` outputs, and matches `"Encountered error in step execution"`.
- Fixed truncated/recreated transcript re-reads in `dream-extract.mjs`: `readJsonlIncremental` signals `reset: true` when `startOffset > st.size` so `extractSessionDelta` resets `baseStep` to `-1` instead of dropping steps `0..prev.step`.
- Fixed Markdown drift audit false positives in `dream-audit.mjs`: stripped inline code spans before `dead-path` and `relative-date` checks, ignored non-`file:` URI schemes (such as `vscode://`, `obsidian://`, `ftp://`) while preserving Windows drive paths, and exempted `README.md`/`MEMORY.md` indexes under `docs/solutions/`.
- Fixed `restoreBackup` to keep `dream-digest.json` `sourceHashes` in sync after restoring or deleting files, and to return `E_NO_BACKUPS` when `backups/` is empty.
- Guarded `resolveWorkspaceRoot` against unsafe OS, `$HOME`, filesystem root, and raw temp directories (`isUnsafeWorkspaceRoot`).
- Fixed `parseCliArgs` to accept flags before or after the subcommand, allow empty `--reason ""`, and exit with code `2` on unknown flags/subcommands or missing option values.
- Aligned `README.md` (`.last-consolidated mtime`, `Prune & Stage`) and added root `MEMORY.md` to `DEFAULT_POLICY.targets` to match `skills/dream/SKILL.md`.

### Added
- Added `ingest <transcript.jsonl> [--id <cid>]` CLI subcommand for cold-start session registration before `Stop` hooks accumulate history.
- Added `tombstone --text "<line>"` support to hash rejected memory lines directly from the CLI.
- Enriched `status` output with `distinctSessions`, `pendingSessions`, `lastConsolidatedAt`, `lockHeld`, `tombstonesCount`, `deltaRecords`, and `backupsCount`.

## [0.2.1] - 2026-11-30

### Fixed
- Fixed partial-line loss in `dream-extract.mjs` (`readJsonlIncremental` now leaves `nextOffset` unchanged when a trailing line lacks a newline and fails `JSON.parse`).
- Synchronized `applyChanges` and `restoreBackup` on `.consolidate-lock` and reset cumulative `dream-digest.json` delta counters after `apply`.
- Fixed off-by-one session counting in `handleStop` (triggers on the `minSessions`-th distinct session) and bounded `sessions.jsonl` growth when `AGY_DREAM_AUTO=0`.
- Wired `--worker` flag in `dream-audit.mjs` to keep detached workers quiet on stdout.

### Added
- Integrated `ce-compound` cheapest-durable-form ladder, counterfactual filter, and test/lint retirement rules into `skills/dream/SKILL.md`.
- Added minimal SVG icon (`assets/logo.svg`) referenced by `plugin.json`.

## [0.2.0] - 2026-11-30

### Changed
- Replaced the external `agentdream` Python CLI wrapper with a pure zero-dependency Node.js ESM two-tier consolidation architecture (`scripts/dream-lib.mjs`, `scripts/dream-extract.mjs`, `scripts/dream-audit.mjs`, `scripts/dream-hook.mjs`).
- Moved automatic trigger from blocking `SessionStart` to a `<5 ms` cheapest-first gated `Stop` hook (`>= 24h`, `10 min` scan throttle, `>= 5` distinct sessions, PID+`mtime` lock with failure rollback) spawning a detached worker.
- Converted `SessionStart` into a `<2 ms` read-only notifier emitting a valid Antigravity `injectSteps` single-line hint once per unread digest.
- Adopted hybrid JSONL/JSON persistence under `PLUGIN_DATA/<ws-hash>/`: lock-free `O_APPEND` `sessions.jsonl`, `delta-latest.jsonl`, `runs.jsonl`, `tombstones.jsonl` plus atomic `dream-digest.json` and `cursor.json`.

### Added
- Native incremental Antigravity `transcript.jsonl` delta extractor with pre-LLM secret redaction and `<cid>:<step>` citations.
- Tier-1 deterministic drift auditor checking live repository paths (`dead-path`), unanchored relative dates (`relative-date`), normalized Jaccard duplicates (`duplicate-note`), `MEMORY.md` caps (`index-cap`), and `docs/solutions/*.md` frontmatter (`frontmatter-invalid`).
- Safe `apply` / `restore` / `tombstone` / `status` CLI enforcing authority separation (`audit-only` protection for `AGENTS.md`, `CODING_STANDARDS.md`, `REVIEW.md`, `CLAUDE.md`), SHA-256 optimistic concurrency, bounded shrink guard (`<= 50%`), tombstone non-resurrection, and automatic backups.
- Tier-2 `/dream` skill running 4-phase consolidation in a fresh built-in `research`/`self` subagent (`1x` quota) with standalone IDE inline fallback.
- Comprehensive `node:test` test matrix (`dream-lib.test.mjs`, `dream-audit.test.mjs`, `manifests.test.mjs`) including live hit/miss execution of `hooks.json` inline ESM loaders.

### Removed
- Removed broken `hooks/dream-run.mjs` and false-positive `tests/dream-run.test.mjs`.

## [0.1.0] - 2026-11-30

### Added
- Initial draft scaffold wrapping external `agentdream` CLI.
