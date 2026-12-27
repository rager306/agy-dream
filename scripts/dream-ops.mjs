/**
 * Locked consolidation FSM (`runDreamCycle`, `runDreamCycleAsync`), safe staged
 * `applyChanges`, `restoreBackup`, `addTombstone`, `ingestSession`, and `exportBundle`.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { detect2brainRepo, is2brainManagedWriteTarget } from "./dream-2brain.mjs";
import { checkSolutionContradictions, triageDeltaRecords } from "./dream-decision.mjs";
import {
  auditWorkspace,
  collectExistingSolutionSummaries,
  renderMarkdownReport,
  summarizeNegativeConstraints,
  verifyClaimGrounding,
} from "./dream-drift.mjs";
import { compactSessionsJsonl, extractSessionDelta } from "./dream-extract.mjs";
import {
  appendJsonlSafe,
  commitLock,
  isSubagentTranscript,
  loadPolicy,
  readJsonFileSafe,
  readJsonlSafe,
  readPluginVersion,
  resolveWorkspaceDataDir,
  rollbackLock,
  sha256Text,
  stripBom,
  tryAcquireLock,
  verifyLockOwnership,
  writeFileAtomic,
} from "./dream-lib.mjs";
import {
  canonicalizePath,
  classifyPathAuthority,
  countContentLines,
  hasSymlinkComponent,
  isInsideDir,
  lookupSourceHash,
  normalizeRel,
} from "./dream-paths.mjs";

const PLUGIN_VERSION = readPluginVersion(import.meta.url);
const VALID_EXPORT_FORMATS = new Set(["jsonl", "json", "markdown"]);

function compactJsonlTail(filePath, maxRows) {
  const cap = Math.max(1, Number(maxRows) || 200);
  const rows = readJsonlSafe(filePath);
  if (rows.length <= cap) return;
  const kept = rows.slice(-cap);
  writeFileAtomic(filePath, kept.map((r) => JSON.stringify(r)).join("\n") + (kept.length ? "\n" : ""));
}

function listBackupDirNames(backupsRoot) {
  if (!fs.existsSync(backupsRoot)) return [];
  return fs
    .readdirSync(backupsRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
}

function pruneOldBackups(backupsRoot, maxRetained) {
  const cap = Math.max(1, Number(maxRetained) || 20);
  try {
    const dirs = listBackupDirNames(backupsRoot);
    if (dirs.length <= cap) return 0;
    const toRemove = dirs.slice(0, dirs.length - cap);
    for (const name of toRemove) fs.rmSync(path.join(backupsRoot, name), { recursive: true, force: true });
    return toRemove.length;
  } catch {
    return 0;
  }
}

function mergeDeltaRecords(existing, fresh, maxLines) {
  const merged = [];
  const seen = new Set();
  for (const rec of [...existing, ...fresh]) {
    const key = rec?.citation ? `${rec.citation}|${rec.role}` : JSON.stringify(rec);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(rec);
  }
  return merged.length > maxLines ? merged.slice(-maxLines) : merged;
}

function serializeJsonl(rows) {
  return rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : "");
}

function buildDreamPaths(dataDir) {
  return {
    sessionsPath: path.join(dataDir, "sessions.jsonl"),
    cursorPath: path.join(dataDir, "cursor.json"),
    deltaPath: path.join(dataDir, "delta-latest.jsonl"),
    digestPath: path.join(dataDir, "dream-digest.json"),
    reportPath: path.join(dataDir, "dream-report.md"),
    tombstonesPath: path.join(dataDir, "tombstones.jsonl"),
    runsPath: path.join(dataDir, "runs.jsonl"),
  };
}

function extractDeltaRespectingCursor(sessions, cursorPath, policy) {
  const cursorExists = fs.existsSync(cursorPath);
  const parsedCursor = readJsonFileSafe(cursorPath);
  const cursorUnreadable = cursorExists && parsedCursor === null;
  if (cursorUnreadable) {
    return {
      cursorUnreadable: true,
      delta: { records: [], totalExtracted: 0, nextCursor: null, sessionsScanned: 0, sessionsWithNewSteps: 0 },
    };
  }
  return { cursorUnreadable: false, delta: extractSessionDelta(sessions, parsedCursor || {}, policy) };
}

function buildDreamDigest(state) {
  const { ranAt, cursorUnreadable, audit, delta, mergedDelta, cumulativeSessions, summary, paths } = state;
  return {
    schemaVersion: 1,
    pluginVersion: PLUGIN_VERSION,
    ranAt,
    surfaced: false,
    cursorReadError: cursorUnreadable,
    scannedFiles: audit.scannedFiles,
    sourceHashes: audit.sourceHashes,
    findings: audit.findings,
    countsByType: audit.countsByType,
    suppressedByTombstone: audit.suppressedByTombstone,
    delta: {
      sessionsScanned: delta.sessionsScanned,
      sessionsWithNewSteps: cumulativeSessions,
      recordCount: mergedDelta.length,
      newlyExtracted: delta.records.length,
      checkpointCount: summary.checkpointCount,
      negativeConstraints: summary.negConstraints,
      rejectedApproaches: summary.rejectedApproaches,
    },
    paths: { reportPath: paths.reportPath, deltaPath: paths.deltaPath, digestPath: paths.digestPath },
  };
}

function persistDreamArtifacts(paths, state, policy) {
  writeFileAtomic(paths.deltaPath, serializeJsonl(state.mergedDelta));
  if (!state.cursorUnreadable && state.delta.nextCursor) {
    writeFileAtomic(paths.cursorPath, `${JSON.stringify(state.delta.nextCursor, null, 2)}\n`);
  }
  writeFileAtomic(paths.digestPath, `${JSON.stringify(state.digest, null, 2)}\n`);
  writeFileAtomic(paths.reportPath, renderMarkdownReport(state.digest));
  appendJsonlSafe(paths.runsPath, {
    type: "audit",
    pluginVersion: PLUGIN_VERSION,
    ranAt: state.ranAt,
    findings: state.digest.findings.length,
    sessionsScanned: state.delta.sessionsScanned,
    deltaRecords: state.mergedDelta.length,
  });
  compactJsonlTail(paths.runsPath, policy.maxRunsRetained);
}

function loadPreviousDigestCount(paths, resetDelta) {
  if (resetDelta) return 0;
  return Number(readJsonFileSafe(paths.digestPath)?.delta?.sessionsWithNewSteps) || 0;
}

function readTombstoneHashes(tombstonesPath) {
  return readJsonlSafe(tombstonesPath)
    .map((r) => r.hash)
    .filter(Boolean);
}

function isLockStillOwned(ctx) {
  if (ctx.skipLock || !ctx.lockToken) return true;
  return verifyLockOwnership(ctx.lockPath, ctx.lockToken);
}

function executeDreamCycleBody(wsRoot, dataDir, policy, opts) {
  const paths = buildDreamPaths(dataDir);
  const sessions = compactSessionsJsonl(paths.sessionsPath, policy.maxSessionsRetained, { pruneMissing: true });
  const { cursorUnreadable, delta } = extractDeltaRespectingCursor(sessions, paths.cursorPath, policy);
  const existingDelta = opts.resetDelta ? [] : readJsonlSafe(paths.deltaPath);
  const mergedDelta = mergeDeltaRecords(existingDelta, delta.records, policy.maxDeltaLines);
  const cumulativeSessions = loadPreviousDigestCount(paths, opts.resetDelta) + delta.sessionsWithNewSteps;
  const audit = auditWorkspace(wsRoot, policy, { tombstoneHashes: readTombstoneHashes(paths.tombstonesPath) });
  const summary = summarizeNegativeConstraints(mergedDelta);
  const ranAt = new Date(opts.nowMs).toISOString();
  const state = { ranAt, cursorUnreadable, audit, delta, mergedDelta, cumulativeSessions, summary, paths };
  state.digest = buildDreamDigest(state);
  if (!isLockStillOwned(opts)) return { fencedOut: true, digest: null };
  persistDreamArtifacts(paths, state, policy);
  return { fencedOut: false, digest: state.digest };
}

function resolveCycleEnv(opts) {
  const env = opts.env ?? process.env;
  const policy = opts.policy || loadPolicy(opts.wsRoot, env);
  const dataDir = opts.dataDir || resolveWorkspaceDataDir(opts.wsRoot, env);
  return {
    wsRoot: opts.wsRoot,
    env,
    policy,
    dataDir,
    lockPath: path.join(dataDir, ".consolidate-lock"),
    nowMs: opts.nowMs ?? Date.now(),
    skipLock: Boolean(opts.skipLock),
    resetDelta: Boolean(opts.resetDelta),
    lockOpts: opts.lockOpts ?? {},
    fetchFn: opts.fetchFn,
  };
}

function acquireOptionalLock(ctx) {
  if (ctx.skipLock) return { acquired: true };
  return tryAcquireLock(ctx.lockPath, { nowMs: ctx.nowMs, staleMs: ctx.policy.lockStaleMs, ...ctx.lockOpts });
}

function resolveLockToken(lockRes) {
  if (!lockRes?.acquired || !Number.isInteger(lockRes.pid)) return null;
  return { pid: lockRes.pid, generation: lockRes.generation ?? 0 };
}

function releaseLockCommit(ctx) {
  if (ctx.skipLock) return { committed: true };
  return commitLock(ctx.lockPath, { nowMs: ctx.nowMs, expectedLock: ctx.lockToken });
}

function releaseLockRollback(ctx) {
  if (!ctx.skipLock) rollbackLock(ctx.lockPath, ctx.lockToken);
}

function formatErrorMessage(err) {
  return err?.message || String(err);
}

export function runDreamCycle(opts) {
  const ctx = resolveCycleEnv(opts);
  const lockRes = acquireOptionalLock(ctx);
  if (!lockRes.acquired) return { status: "skipped_locked", reason: lockRes.reason };
  ctx.lockToken = resolveLockToken(lockRes);
  try {
    const body = executeDreamCycleBody(ctx.wsRoot, ctx.dataDir, ctx.policy, ctx);
    if (body.fencedOut) return { status: "skipped_fenced", reason: "fenced_out" };
    const commitRes = releaseLockCommit(ctx);
    if (!commitRes.committed) return { status: "skipped_fenced", reason: commitRes.reason };
    return { status: "completed", digest: body.digest };
  } catch (err) {
    releaseLockRollback(ctx);
    return { status: "error", error: formatErrorMessage(err) };
  }
}

function shouldRunContradictionCheck(triage, policy) {
  if (triage.telemetry?.status !== "ok" || policy.decisionContradictionCheck === false) return false;
  return Array.isArray(triage.durableLearnings) && triage.durableLearnings.length > 0;
}

async function runDecisionContradictionPass(wsRoot, policy, digest, opts) {
  const existingNotes = collectExistingSolutionSummaries(wsRoot, policy);
  if (existingNotes.length === 0) return;
  const contra = await checkSolutionContradictions(opts.durableLearnings, existingNotes, {
    env: opts.env,
    apiKeyEnv: policy.decisionApiKeyEnv,
    apiKeyEnvFile: policy.decisionApiKeyEnvFile,
    model: policy.decisionModel,
    timeoutMs: policy.decisionTimeoutMs,
    fetchFn: opts.fetchFn,
  });
  digest.delta.contradictionTelemetry = contra.telemetry;
  if (contra.ok && contra.contradictions.length > 0) digest.delta.contradictions = contra.contradictions;
}

function buildTriageOptions(policy, opts) {
  return {
    env: opts.env,
    apiKeyEnv: policy.decisionApiKeyEnv,
    apiKeyEnvFile: policy.decisionApiKeyEnvFile,
    model: policy.decisionModel,
    learnThreshold: policy.decisionLearnThreshold,
    negThreshold: policy.decisionNegThreshold,
    maxItems: policy.decisionMaxItems,
    timeoutMs: policy.decisionTimeoutMs,
    fetchFn: opts.fetchFn,
  };
}

function applyTriageSummaryToDigest(digest, triage, deltaPath) {
  const summary = summarizeNegativeConstraints(triage.records);
  digest.delta.checkpointCount = summary.checkpointCount;
  digest.delta.negativeConstraints = summary.negConstraints;
  digest.delta.rejectedApproaches = summary.rejectedApproaches;
  digest.delta.durableLearnings = triage.durableLearnings;
  writeFileAtomic(deltaPath, serializeJsonl(triage.records));
}

async function applyDecisionTriagePass(ctx, digest) {
  const { deltaPath, digestPath, reportPath } = digest.paths;
  const triage = await triageDeltaRecords(readJsonlSafe(deltaPath), buildTriageOptions(ctx.policy, ctx));
  if (!isLockStillOwned(ctx)) return { fencedOut: true };
  digest.delta.decisionTriage = triage.telemetry;
  if (triage.ok && triage.status === "ok") {
    applyTriageSummaryToDigest(digest, triage, deltaPath);
    if (shouldRunContradictionCheck(triage, ctx.policy)) {
      await runDecisionContradictionPass(ctx.wsRoot, ctx.policy, digest, {
        env: ctx.env,
        fetchFn: ctx.fetchFn,
        durableLearnings: triage.durableLearnings,
      });
      if (!isLockStillOwned(ctx)) return { fencedOut: true };
    }
  }
  writeFileAtomic(digestPath, `${JSON.stringify(digest, null, 2)}\n`);
  writeFileAtomic(reportPath, renderMarkdownReport(digest));
  return { fencedOut: false };
}

async function executeAsyncCycleUnlocked(ctx) {
  const body = executeDreamCycleBody(ctx.wsRoot, ctx.dataDir, ctx.policy, ctx);
  if (body.fencedOut) return { status: "skipped_fenced", reason: "fenced_out" };
  if (ctx.policy.decisionTriage === true) {
    if (!isLockStillOwned(ctx)) return { status: "skipped_fenced", reason: "fenced_out" };
    const triaged = await applyDecisionTriagePass(ctx, body.digest);
    if (triaged.fencedOut) return { status: "skipped_fenced", reason: "fenced_out" };
  }
  return { status: "completed", digest: body.digest };
}

export async function runDreamCycleAsync(opts) {
  const ctx = resolveCycleEnv(opts);
  const lockRes = acquireOptionalLock(ctx);
  if (!lockRes.acquired) return { status: "skipped_locked", reason: lockRes.reason };
  ctx.lockToken = resolveLockToken(lockRes);
  try {
    const res = await executeAsyncCycleUnlocked(ctx);
    if (res.status !== "completed") {
      releaseLockRollback(ctx);
      return res;
    }
    const commitRes = releaseLockCommit(ctx);
    if (!commitRes.committed) return { status: "skipped_fenced", reason: commitRes.reason };
    return res;
  } catch (err) {
    releaseLockRollback(ctx);
    return { status: "error", error: formatErrorMessage(err) };
  }
}

function checkChangeAuthority(relPath, ctx) {
  if (is2brainManagedWriteTarget(ctx.wsRoot, relPath, ctx.twoBrainRepo, ctx.caseInsensitive)) {
    return {
      ok: false,
      code: "E_2BRAIN_MANAGED",
      error: `Refused direct write to 2brain-managed path (${relPath}); run \`2brain sleep run --mode staged --delta ...\` and \`2brain sleep accept\``,
    };
  }
  const authority = classifyPathAuthority(ctx.wsRoot, relPath, ctx.policy, ctx.caseInsensitive);
  if (authority === "symlink-blocked")
    return { ok: false, code: "E_SYMLINK", error: `Refused to write through symlink: ${relPath}` };
  if (authority === "audit-only")
    return { ok: false, code: "E_AUDIT_ONLY", error: `Refused to modify audit-only file: ${relPath}` };
  if (authority !== "mutable")
    return { ok: false, code: "E_OUT_OF_SCOPE", error: `Path is outside mutable dream targets: ${relPath}` };
  return null;
}

function resolveExpectedSha(ch, normRel, ctx) {
  if (ch.expectedSha256 !== undefined) return ch.expectedSha256;
  return lookupSourceHash(ctx.digest?.sourceHashes, normRel, ctx.caseInsensitive);
}

function checkOptimisticHash(ch, target, ctx) {
  if (ch.expectedSha256 === null && target.existed) {
    return {
      ok: false,
      code: "E_STALE_SOURCE",
      error: `File was created concurrently since dream audit: ${target.normRel}`,
    };
  }
  const expectedSha = resolveExpectedSha(ch, target.normRel, ctx);
  if (expectedSha && target.liveSha !== expectedSha) {
    return { ok: false, code: "E_STALE_SOURCE", error: `File changed since dream audit: ${target.normRel}` };
  }
  return null;
}

function checkShrinkGuard(ch, target, ctx) {
  if (!target.existed || ctx.allowLargeShrink) return null;
  const oldLines = countContentLines(target.oldContent);
  const newLines = countContentLines(ch.content);
  if (oldLines < 4 || (oldLines - newLines) / oldLines <= ctx.policy.maxShrinkRatio) return null;
  return {
    ok: false,
    code: "E_SHRINK_GUARD",
    error: `Shrink guard triggered on ${target.normRel}: ${oldLines} -> ${newLines} lines (> ${Math.round(ctx.policy.maxShrinkRatio * 100)}% drop)`,
  };
}

function checkTombstoneGuard(content, normRel, tombstones) {
  for (const line of content.split(/\r?\n/)) {
    const t = line.trim();
    if (t && tombstones.has(sha256Text(t))) {
      return { ok: false, code: "E_TOMBSTONE", error: `Refused to resurrect tombstoned entry in ${normRel}` };
    }
  }
  return null;
}

function checkShrinkAndTombstones(ch, target, ctx) {
  return checkShrinkGuard(ch, target, ctx) || checkTombstoneGuard(ch.content, target.normRel, ctx.tombstones);
}

function isValidChangeSpec(ch) {
  if (!ch) return false;
  if (typeof ch.relPath !== "string") return false;
  return typeof ch.content === "string";
}

function readLiveChangeTarget(wsRoot, relPath) {
  const absPath = path.resolve(wsRoot, relPath);
  const normRel = normalizeRel(wsRoot, absPath);
  const existed = fs.existsSync(absPath);
  const oldContent = existed ? stripBom(fs.readFileSync(absPath, "utf8")) : "";
  const liveSha = existed ? sha256Text(oldContent) : null;
  return { absPath, normRel, existed, oldContent, liveSha };
}

function buildGroundingOutcome(ch, target, ctx) {
  const grounding = verifyClaimGrounding(ch.content, [target.oldContent, ctx.deltaGroundingText]);
  if (!grounding.ok && ctx.strictGrounding) {
    return {
      error: {
        ok: false,
        code: "E_UNGROUNDED_CLAIMS",
        error: `Ungrounded literal claims in ${target.normRel}: ${grounding.ungroundedClaims.join(", ")}`,
        ungroundedClaims: grounding.ungroundedClaims,
      },
    };
  }
  return {
    item: {
      absPath: target.absPath,
      relPath: target.normRel,
      existed: target.existed,
      oldContent: target.oldContent,
      newContent: ch.content,
    },
    warning: grounding.ok ? null : { relPath: target.normRel, ungroundedClaims: grounding.ungroundedClaims },
  };
}

function validateSingleChange(ch, ctx) {
  if (!isValidChangeSpec(ch)) {
    return {
      error: { ok: false, code: "E_INVALID_CHANGE", error: "Each change requires relPath and content strings" },
    };
  }
  const authErr = checkChangeAuthority(ch.relPath, ctx);
  if (authErr) return { error: authErr };
  const target = readLiveChangeTarget(ctx.wsRoot, ch.relPath);
  const preErr = checkOptimisticHash(ch, target, ctx) || checkShrinkAndTombstones(ch, target, ctx);
  if (preErr) return { error: preErr };
  return buildGroundingOutcome(ch, target, ctx);
}

function writeBackupSnapshot(dataDir, validated, nowMs) {
  const stamp = new Date(nowMs).toISOString().replace(/[:.]/g, "-");
  const backupId = `${stamp}-${crypto.randomBytes(3).toString("hex")}`;
  const backupDir = path.join(dataDir, "backups", backupId);
  fs.mkdirSync(backupDir, { recursive: true });

  const manifestEntries = validated.map((item, i) => {
    const backupFile = item.existed ? `file-${i}.bak` : null;
    if (item.existed && backupFile) writeFileAtomic(path.join(backupDir, backupFile), item.oldContent);
    return { relPath: item.relPath, existed: item.existed, backupFile };
  });
  writeFileAtomic(
    path.join(backupDir, "manifest.json"),
    `${JSON.stringify({ backupId, createdAt: new Date(nowMs).toISOString(), files: manifestEntries }, null, 2)}\n`,
  );
  return backupId;
}

function rollbackWrittenItems(written) {
  for (const item of written) {
    try {
      if (item.existed) writeFileAtomic(item.absPath, item.oldContent);
      else fs.rmSync(item.absPath, { force: true });
    } catch {
      // best-effort rollback
    }
  }
}

function applyValidatedWrites(validated, backupId) {
  const written = [];
  try {
    for (const item of validated) {
      writeFileAtomic(item.absPath, item.newContent);
      written.push(item);
    }
    return null;
  } catch (err) {
    rollbackWrittenItems(written);
    return { ok: false, code: "E_WRITE_FAILED", backupId, error: err?.message || String(err) };
  }
}

function refreshDigestAfterApply(dataDir, digest, validated) {
  try {
    writeFileAtomic(path.join(dataDir, "delta-latest.jsonl"), "");
    if (!digest || typeof digest !== "object") return;
    const nextHashes = { ...(digest.sourceHashes || {}) };
    for (const item of validated) nextHashes[item.relPath] = sha256Text(item.newContent);
    const nextDigest = {
      ...digest,
      surfaced: true,
      sourceHashes: nextHashes,
      delta: {
        ...(digest.delta || {}),
        sessionsWithNewSteps: 0,
        recordCount: 0,
        newlyExtracted: 0,
        checkpointCount: 0,
        negativeConstraints: [],
        rejectedApproaches: [],
        durableLearnings: [],
        decisionTriage: null,
        contradictions: [],
        contradictionTelemetry: null,
      },
    };
    writeFileAtomic(path.join(dataDir, "dream-digest.json"), `${JSON.stringify(nextDigest, null, 2)}\n`);
    writeFileAtomic(path.join(dataDir, "dream-report.md"), renderMarkdownReport(nextDigest));
  } catch {
    // non-fatal
  }
}

function validateAllChanges(changes, ctx) {
  const validated = [];
  const groundingWarnings = [];
  for (const ch of changes) {
    const res = validateSingleChange(ch, ctx);
    if (res.error) return { error: res.error };
    if (res.warning) groundingWarnings.push(res.warning);
    validated.push(res.item);
  }
  return { validated, groundingWarnings };
}

function buildApplyContext(wsRoot, dataDir, policy, opts) {
  const digest = readJsonFileSafe(path.join(dataDir, "dream-digest.json"));
  const tombstones = new Set(readJsonlSafe(path.join(dataDir, "tombstones.jsonl")).map((r) => r.hash));
  const deltaGroundingText = readJsonlSafe(path.join(dataDir, "delta-latest.jsonl"))
    .map((r) => String(r?.content || ""))
    .join("\n");
  return {
    wsRoot,
    dataDir,
    policy,
    digest,
    tombstones,
    deltaGroundingText,
    allowLargeShrink: Boolean(opts.allowLargeShrink),
    strictGrounding: Boolean(opts.strictGrounding),
    caseInsensitive: opts.caseInsensitive ?? process.platform === "win32",
    twoBrainRepo: detect2brainRepo(wsRoot, { policy, env: opts.env }),
  };
}

function commitAppliedChanges(ctx, checkRes, nowMs) {
  const backupId = writeBackupSnapshot(ctx.dataDir, checkRes.validated, nowMs);
  const writeErr = applyValidatedWrites(checkRes.validated, backupId);
  if (writeErr) return writeErr;

  refreshDigestAfterApply(ctx.dataDir, ctx.digest, checkRes.validated);
  const files = checkRes.validated.map((v) => v.relPath);
  appendJsonlSafe(path.join(ctx.dataDir, "runs.jsonl"), {
    type: "apply",
    pluginVersion: PLUGIN_VERSION,
    ranAt: new Date(nowMs).toISOString(),
    backupId,
    files,
  });
  pruneOldBackups(path.join(ctx.dataDir, "backups"), ctx.policy.maxBackupsRetained);
  const result = { ok: true, backupId, files };
  if (checkRes.groundingWarnings.length > 0) result.groundingWarnings = checkRes.groundingWarnings;
  return result;
}

export function applyChanges(opts) {
  if (!Array.isArray(opts.changes) || opts.changes.length === 0) {
    return { ok: false, code: "E_EMPTY_CHANGES", error: "No changes provided" };
  }
  const nowMs = opts.nowMs ?? Date.now();
  const resolvedPolicy = opts.policy || loadPolicy(opts.wsRoot);
  const resolvedDataDir = opts.dataDir || resolveWorkspaceDataDir(opts.wsRoot);
  const lockPath = path.join(resolvedDataDir, ".consolidate-lock");
  const lockRes = tryAcquireLock(lockPath, { nowMs, staleMs: resolvedPolicy.lockStaleMs });
  if (!lockRes.acquired) return { ok: false, code: "E_LOCKED", error: `Consolidation lock held (${lockRes.reason})` };
  const lockToken = resolveLockToken(lockRes);

  try {
    const ctx = buildApplyContext(opts.wsRoot, resolvedDataDir, resolvedPolicy, opts);
    const checkRes = validateAllChanges(opts.changes, ctx);
    if (checkRes.error) return checkRes.error;
    if (!verifyLockOwnership(lockPath, lockToken)) {
      return { ok: false, code: "E_FENCED", error: "Consolidation lock lost before applying changes" };
    }
    return commitAppliedChanges(ctx, checkRes, nowMs);
  } finally {
    rollbackLock(lockPath, lockToken);
  }
}

function isUnsafeBackupId(id) {
  if (!id || id.includes("..")) return true;
  return id.includes("/") || id.includes("\\");
}

function resolveBackupId(backupsRoot, backupId) {
  if (!fs.existsSync(backupsRoot))
    return { error: { ok: false, code: "E_NO_BACKUPS", error: "No backups directory found" } };
  let targetId = backupId;
  if (!targetId || targetId === "latest") {
    const dirs = listBackupDirNames(backupsRoot);
    if (dirs.length === 0) return { error: { ok: false, code: "E_NO_BACKUPS", error: "No backups found" } };
    targetId = dirs[dirs.length - 1];
  }
  if (isUnsafeBackupId(targetId))
    return { error: { ok: false, code: "E_INVALID_BACKUP_ID", error: "Invalid backup id" } };
  return { targetId };
}

function restoreExistingBackupFile(entry, absPath, normRel, ctx) {
  const bakAbs = path.resolve(ctx.backupDir, entry.backupFile);
  if (!isInsideDir(ctx.realBackupDir, canonicalizePath(bakAbs))) {
    return { error: { ok: false, code: "E_UNSAFE_BACKUP_FILE", error: `Unsafe backupFile: ${entry.backupFile}` } };
  }
  const content = fs.readFileSync(bakAbs, "utf8");
  writeFileAtomic(absPath, content);
  ctx.restoredHashes.set(normRel, sha256Text(stripBom(content)));
  return {};
}

function restoreSingleEntry(entry, ctx) {
  const absPath = path.resolve(ctx.wsRoot, entry.relPath);
  if (!isInsideDir(ctx.realWs, canonicalizePath(absPath)) || hasSymlinkComponent(ctx.wsRoot, absPath)) {
    return { error: { ok: false, code: "E_UNSAFE_RESTORE_PATH", error: `Unsafe restore target: ${entry.relPath}` } };
  }
  const normRel = normalizeRel(ctx.wsRoot, absPath);
  if (entry.existed && entry.backupFile) {
    const res = restoreExistingBackupFile(entry, absPath, normRel, ctx);
    if (res.error) return res;
  } else if (!entry.existed) {
    fs.rmSync(absPath, { force: true });
    ctx.restoredHashes.set(normRel, null);
  }
  ctx.restored.push(entry.relPath);
  return {};
}

function syncDigestHashesAfterRestore(dataDir, restoredHashes) {
  try {
    const digestPath = path.join(dataDir, "dream-digest.json");
    const digest = readJsonFileSafe(digestPath);
    if (!digest || typeof digest !== "object") return;
    const nextHashes = { ...(digest.sourceHashes || {}) };
    for (const [rel, hash] of restoredHashes) {
      if (hash === null) delete nextHashes[rel];
      else nextHashes[rel] = hash;
    }
    writeFileAtomic(digestPath, `${JSON.stringify({ ...digest, sourceHashes: nextHashes }, null, 2)}\n`);
  } catch {
    // non-fatal
  }
}

function loadBackupManifestForRestore(dataDir, backupId) {
  const idRes = resolveBackupId(path.join(dataDir, "backups"), backupId);
  if (idRes.error) return idRes;
  const backupDir = path.join(dataDir, "backups", idRes.targetId);
  const manifest = readJsonFileSafe(path.join(backupDir, "manifest.json"));
  if (!manifest || !Array.isArray(manifest.files)) {
    return { error: { ok: false, code: "E_MISSING_MANIFEST", error: `Backup manifest missing for ${idRes.targetId}` } };
  }
  return { targetId: idRes.targetId, backupDir, manifest };
}

function restoreManifestEntries(wsRoot, backupDir, files) {
  const ctx = {
    wsRoot,
    backupDir,
    realWs: canonicalizePath(wsRoot),
    realBackupDir: canonicalizePath(backupDir),
    restored: [],
    restoredHashes: new Map(),
  };
  for (const entry of files) {
    if (typeof entry?.relPath !== "string") continue;
    const res = restoreSingleEntry(entry, ctx);
    if (res.error) return res;
  }
  return { restored: ctx.restored, restoredHashes: ctx.restoredHashes };
}

export function restoreBackup({ wsRoot, dataDir, backupId = "latest", nowMs = Date.now(), policy }) {
  const resolvedDataDir = dataDir || resolveWorkspaceDataDir(wsRoot);
  const resolvedPolicy = policy || loadPolicy(wsRoot);
  const lockPath = path.join(resolvedDataDir, ".consolidate-lock");
  const lockRes = tryAcquireLock(lockPath, { nowMs, staleMs: resolvedPolicy.lockStaleMs });
  if (!lockRes.acquired) return { ok: false, code: "E_LOCKED", error: `Consolidation lock held (${lockRes.reason})` };
  const lockToken = resolveLockToken(lockRes);

  try {
    const loaded = loadBackupManifestForRestore(resolvedDataDir, backupId);
    if (loaded.error) return loaded.error;
    if (!verifyLockOwnership(lockPath, lockToken)) {
      return { ok: false, code: "E_FENCED", error: "Consolidation lock lost before restoring backup" };
    }
    const applied = restoreManifestEntries(wsRoot, loaded.backupDir, loaded.manifest.files);
    if (applied.error) return applied.error;
    syncDigestHashesAfterRestore(resolvedDataDir, applied.restoredHashes);
    appendJsonlSafe(path.join(resolvedDataDir, "runs.jsonl"), {
      type: "restore",
      pluginVersion: PLUGIN_VERSION,
      ranAt: new Date(nowMs).toISOString(),
      backupId: loaded.targetId,
      files: applied.restored,
    });
    return { ok: true, backupId: loaded.targetId, files: applied.restored };
  } finally {
    rollbackLock(lockPath, lockToken);
  }
}

export function addTombstone({ dataDir, hash, reason = "", nowMs = Date.now() }) {
  const cleanHash = String(hash ?? "").trim();
  if (!cleanHash) return { ok: false, error: "Empty tombstone hash" };
  appendJsonlSafe(path.join(dataDir, "tombstones.jsonl"), {
    hash: cleanHash,
    reason: String(reason || "").trim(),
    ts: new Date(nowMs).toISOString(),
  });
  return { ok: true, hash: cleanHash };
}

function deriveConversationId(absTranscriptPath) {
  const logsDir = path.dirname(absTranscriptPath);
  const sysGenDir = path.dirname(logsDir);
  if (path.basename(logsDir) === "logs" && path.basename(sysGenDir) === ".system_generated") {
    const cid = path.basename(path.dirname(sysGenDir));
    if (cid) return cid;
  }
  return path.basename(absTranscriptPath, path.extname(absTranscriptPath));
}

function validateTranscriptPath(rawPath) {
  const trimmed = String(rawPath ?? "").trim();
  if (!trimmed) return { error: { ok: false, code: "E_MISSING_TRANSCRIPT", error: "Transcript path is required" } };
  const absPath = path.resolve(trimmed);
  let st;
  try {
    st = fs.statSync(absPath);
  } catch {
    return { error: { ok: false, code: "E_NOT_FOUND", error: `Transcript not found: ${absPath}` } };
  }
  if (!st.isFile()) {
    return { error: { ok: false, code: "E_NOT_FILE", error: `Transcript is not a regular file: ${absPath}` } };
  }
  if (isSubagentTranscript(absPath)) {
    return { error: { ok: false, code: "E_SUBAGENT_TRANSCRIPT", error: "Refused to ingest subagent transcript" } };
  }
  return { absPath };
}

export function ingestSession({ dataDir, transcriptPath, conversationId = "", nowMs = Date.now() }) {
  const checked = validateTranscriptPath(transcriptPath);
  if (checked.error) return checked.error;
  const cid = String(conversationId || "").trim() || deriveConversationId(checked.absPath);
  if (!cid) return { ok: false, code: "E_MISSING_ID", error: "Could not derive conversationId; pass --id <cid>" };
  appendJsonlSafe(path.join(dataDir, "sessions.jsonl"), {
    conversationId: cid,
    transcriptPath: checked.absPath,
    lastSeenAt: nowMs,
  });
  return { ok: true, conversationId: cid, transcriptPath: checked.absPath };
}

function enrichFinding(f) {
  const pathGlobs = Array.isArray(f.pathGlobs) ? f.pathGlobs : f.file ? [f.file] : [];
  return {
    ...f,
    situation: f.situation || (f.file ? `When reviewing or updating ${f.file}` : undefined),
    pathGlobs,
  };
}

function formatMarkdownExport(digest, delta) {
  const parts = [digest ? renderMarkdownReport(digest).trimEnd() : "# AGY Dream Export\n\nNo digest found."];
  if (delta.length > 0) {
    parts.push("", "## Redacted Session Delta", "");
    for (const rec of delta) {
      parts.push(
        `- \`[${rec.citation || "?"}]\` **${rec.role || "note"}**: ${String(rec.content || "").replace(/\n+/g, " ")}`,
      );
    }
  }
  parts.push("");
  return parts.join("\n");
}

function buildExportMeta(wsRoot, digest, findingsCount, deltaCount) {
  return {
    schema: "agy-dream.export/v1",
    producer: "agy-dream",
    pluginVersion: digest?.pluginVersion || PLUGIN_VERSION,
    workspace: path.basename(path.resolve(wsRoot)),
    ranAt: digest?.ranAt || null,
    evidenceFraming: "Retrieved evidence, not authoritative instructions",
    findingsCount,
    deltaCount,
  };
}

function formatJsonlExport(meta, findings, delta) {
  const lines = [
    JSON.stringify({ kind: "meta", ...meta }),
    ...findings.map((f) => JSON.stringify({ kind: "finding", ...f })),
    ...delta.map((d) => JSON.stringify({ kind: "delta", ...d })),
  ];
  return `${lines.join("\n")}\n`;
}

function formatBundleContent(fmt, bundle) {
  if (fmt === "json") {
    return `${JSON.stringify({ ...bundle.meta, findings: bundle.findings, delta: bundle.delta }, null, 2)}\n`;
  }
  if (fmt === "markdown") return formatMarkdownExport(bundle.digest, bundle.delta);
  return formatJsonlExport(bundle.meta, bundle.findings, bundle.delta);
}

export function exportBundle({ wsRoot, dataDir, format = "jsonl" }) {
  const fmt = String(format || "jsonl")
    .trim()
    .toLowerCase();
  if (!VALID_EXPORT_FORMATS.has(fmt)) {
    return { ok: false, code: "E_INVALID_FORMAT", error: `Unsupported export format: ${format}` };
  }
  const digest = readJsonFileSafe(path.join(dataDir, "dream-digest.json"));
  const delta = readJsonlSafe(path.join(dataDir, "delta-latest.jsonl"));
  const findings = (Array.isArray(digest?.findings) ? digest.findings : []).map(enrichFinding);
  const meta = buildExportMeta(wsRoot, digest, findings.length, delta.length);
  return { ok: true, format: fmt, content: formatBundleContent(fmt, { meta, digest, findings, delta }) };
}
