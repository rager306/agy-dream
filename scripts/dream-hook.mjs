/**
 * Thin lifecycle hooks (`Stop` gated detached trigger + `SessionStart` read-only notifier)
 * and CLI entrypoint for `agy-dream`. Always fails open with `{}`.
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { detect2brainRepo } from "./dream-2brain.mjs";
import { compactSessionsJsonl } from "./dream-extract.mjs";
import {
  appendJsonlSafe,
  defaultIsProcessAlive,
  isLockHeld,
  isSubagentPayload,
  isSubagentTranscript,
  loadPolicy,
  readJsonFileSafe,
  readJsonlSafe,
  readLastConsolidatedAt,
  readPluginVersion,
  resolveCompactTranscriptPath,
  resolveSharedSessionId,
  resolveWorkspaceDataDir,
  resolveWorkspaceRoot,
  stripBom,
  writeFileAtomic,
} from "./dream-lib.mjs";
import {
  collectSessionRecall,
  collectSessionRecallAsync,
  globMatchesPath,
  packRecallEntries,
  shouldInvokeRecallRerank,
} from "./dream-recall.mjs";

export {
  collectSessionRecall,
  collectSessionRecallAsync,
  globMatchesPath,
  packRecallEntries,
  shouldInvokeRecallRerank,
};

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_SCRIPT = path.join(HERE, "dream-audit.mjs");
const PLUGIN_VERSION = readPluginVersion(import.meta.url);
const MAX_CHECKPOINT_SCAN_BYTES = 2 * 1024 * 1024;
const MAX_STDIN_BYTES = 2 * 1024 * 1024;

function readStampMs(stampPath) {
  try {
    return fs.statSync(stampPath).mtimeMs;
  } catch {
    return 0;
  }
}

function touchStamp(stampPath, nowMs) {
  try {
    fs.mkdirSync(path.dirname(stampPath), { recursive: true });
    fs.writeFileSync(stampPath, "", "utf8");
    const d = new Date(nowMs);
    fs.utimesSync(stampPath, d, d);
  } catch {
    // best-effort
  }
}

function summarizePendingSessions(sessionsPath, sinceMs) {
  const latestById = new Map();
  let newStops = 0;
  for (const row of readJsonlSafe(sessionsPath)) {
    const cid = typeof row?.conversationId === "string" ? row.conversationId.trim() : "";
    if (!cid) continue;
    const seen = Number(row.lastSeenAt) || 0;
    if (seen > sinceMs) newStops += 1;
    const tp = typeof row?.transcriptPath === "string" ? row.transcriptPath.trim() : "";
    const prev = latestById.get(cid);
    if (!prev || seen >= prev.lastSeenAt)
      latestById.set(cid, { conversationId: cid, transcriptPath: tp, lastSeenAt: seen });
  }
  const pendingSessions = [...latestById.values()].filter((e) => e.lastSeenAt > sinceMs);
  return { uniqueCids: pendingSessions.length, newStops, pendingSessions };
}

function resolveCursorWindow(rawCur, effPath, origPath, fileSize) {
  const prevStep = Number.isInteger(rawCur?.step) ? rawCur.step : Number.isInteger(rawCur) ? rawCur : -1;
  const prevOffset = Number.isInteger(rawCur?.offset) && rawCur.offset >= 0 ? rawCur.offset : 0;
  const prevSource = typeof rawCur?.source === "string" ? rawCur.source : "";
  const switchedSource = effPath !== origPath && prevSource !== path.basename(effPath).toLowerCase();
  const reset = !switchedSource && prevOffset > fileSize;
  return { baseStep: reset ? -1 : prevStep, rawStart: switchedSource || reset ? 0 : prevOffset };
}

function readTailChunk(effPath, rawStart, fileSize) {
  const bytesToRead = Math.min(fileSize - rawStart, MAX_CHECKPOINT_SCAN_BYTES);
  const readStart = fileSize - bytesToRead;
  const fd = fs.openSync(effPath, "r");
  const buf = Buffer.alloc(bytesToRead);
  let bytesRead = 0;
  try {
    while (bytesRead < bytesToRead) {
      const n = fs.readSync(fd, buf, bytesRead, bytesToRead - bytesRead, readStart + bytesRead);
      if (n <= 0) break;
      bytesRead += n;
    }
  } finally {
    fs.closeSync(fd);
  }
  const text = buf.subarray(0, bytesRead).toString("utf8");
  if (readStart <= rawStart) return text;
  const firstNl = text.indexOf("\n");
  return firstNl >= 0 ? text.slice(firstNl + 1) : "";
}

function isNewCheckpointLine(line, baseStep) {
  if (!line.includes("CHECKPOINT")) return false;
  try {
    const ev = JSON.parse(stripBom(line).trim());
    if (ev?.type !== "CHECKPOINT") return false;
    return typeof ev.step_index !== "number" || ev.step_index > baseStep;
  } catch {
    return false;
  }
}

function countSessionCheckpoints(sess, cursor, remaining) {
  const effPath = resolveCompactTranscriptPath(sess.transcriptPath);
  if (!effPath || !fs.existsSync(effPath)) return 0;
  try {
    const st = fs.statSync(effPath);
    if (!st.isFile() || st.size === 0) return 0;
    const { baseStep, rawStart } = resolveCursorWindow(
      cursor?.[sess.conversationId],
      effPath,
      sess.transcriptPath,
      st.size,
    );
    if (rawStart >= st.size) return 0;
    let found = 0;
    for (const line of readTailChunk(effPath, rawStart, st.size).split(/\r?\n/)) {
      if (!isNewCheckpointLine(line, baseStep)) continue;
      found += 1;
      if (found >= remaining) break;
    }
    return found;
  } catch {
    return 0;
  }
}

function countPendingCheckpoints(pendingSessions, dataDir, target) {
  if (target <= 0 || pendingSessions.length === 0) return 0;
  const cursor = readJsonFileSafe(path.join(dataDir, "cursor.json")) || {};
  let total = 0;
  for (const sess of pendingSessions) {
    if (total >= target) break;
    total += countSessionCheckpoints(sess, cursor, target - total);
  }
  return total;
}

function defaultSpawnWorker(wsRoot, dataDir) {
  const child = spawn(
    process.execPath,
    [AUDIT_SCRIPT, "audit", "--worker", "--workspace", wsRoot, "--data-dir", dataDir],
    { detached: true, stdio: "ignore", windowsHide: true },
  );
  child.unref();
}

function maybeCompactSessionsFile(sessionsPath, policy, lockCtx = null) {
  try {
    if (lockCtx && isLockHeld(lockCtx.lockPath, lockCtx.nowMs, policy.lockStaleMs, lockCtx.isAlive)) return;
    if (fs.existsSync(sessionsPath) && fs.statSync(sessionsPath).size > 32 * 1024) {
      compactSessionsJsonl(sessionsPath, policy.maxSessionsRetained, { pruneMissing: true });
    }
  } catch {
    // fail open
  }
}

function evaluateCompositeTrigger(summary, withinTimeGate, dataDir, policy) {
  if (!withinTimeGate && summary.uniqueCids >= policy.minSessions) return { trigger: "sessions", newCheckpoints: 0 };
  if (summary.newStops >= policy.minStops) return { trigger: "stops", newCheckpoints: 0 };
  const newCheckpoints = countPendingCheckpoints(summary.pendingSessions, dataDir, policy.minCheckpoints);
  return { trigger: newCheckpoints >= policy.minCheckpoints ? "checkpoints" : "", newCheckpoints };
}

function skipStop(reason) {
  return { skip: { action: "skip", reason, output: {} } };
}

function readTranscriptPath(payload) {
  return typeof payload?.transcriptPath === "string" ? payload.transcriptPath.trim() : "";
}

function isSubagentStop(payload, transcriptPath) {
  return isSubagentPayload(payload) || (Boolean(transcriptPath) && isSubagentTranscript(transcriptPath));
}

function checkStopPayloadEligible(payload) {
  if (payload?.fullyIdle === false) return skipStop("not_idle");
  const transcriptPath = readTranscriptPath(payload);
  if (isSubagentStop(payload, transcriptPath)) return skipStop("subagent");
  const wsRoot = resolveWorkspaceRoot(payload);
  if (!wsRoot || !fs.existsSync(wsRoot)) return skipStop("no_workspace");
  return { skip: null, wsRoot, transcriptPath };
}

function evaluateStopGates(ctx) {
  const { wsRoot, dataDir, sessionsPath, policy, nowMs, opts } = ctx;
  const lastConsolidatedAt = readLastConsolidatedAt(dataDir);
  const withinTimeGate = lastConsolidatedAt > 0 && nowMs - lastConsolidatedAt < policy.minHours * 3_600_000;
  const scanStampPath = path.join(dataDir, ".scan-stamp");
  const lastScanMs = readStampMs(scanStampPath);
  if (lastScanMs > 0 && nowMs - lastScanMs < policy.scanThrottleMs) {
    return { action: "gate_closed", reason: withinTimeGate ? "time_gate" : "scan_throttle", output: {} };
  }

  const summary = summarizePendingSessions(sessionsPath, lastConsolidatedAt);
  const { trigger, newCheckpoints } = evaluateCompositeTrigger(summary, withinTimeGate, dataDir, policy);
  if (!trigger) {
    touchStamp(scanStampPath, nowMs);
    return {
      action: "gate_closed",
      reason: withinTimeGate ? "time_gate" : "session_gate",
      pending: summary.uniqueCids,
      newStops: summary.newStops,
      newCheckpoints,
      output: {},
    };
  }

  const lockPath = path.join(dataDir, ".consolidate-lock");
  if (isLockHeld(lockPath, nowMs, policy.lockStaleMs, opts.isAlive ?? defaultIsProcessAlive)) {
    return { action: "gate_closed", reason: "lock_held", output: {} };
  }
  touchStamp(scanStampPath, nowMs);
  (opts.spawnWorker ?? defaultSpawnWorker)(wsRoot, dataDir);
  return {
    action: "dispatched",
    pending: summary.uniqueCids,
    newStops: summary.newStops,
    newCheckpoints,
    trigger,
    output: {},
  };
}

export function handleStop(payload, opts = {}) {
  try {
    const check = checkStopPayloadEligible(payload);
    if (check.skip) return check.skip;

    const env = opts.env ?? process.env;
    const nowMs = opts.nowMs ?? Date.now();
    const policy = opts.policy ?? loadPolicy(check.wsRoot, env);
    const dataDir = opts.dataDir ?? resolveWorkspaceDataDir(check.wsRoot, env);
    const sessionsPath = path.join(dataDir, "sessions.jsonl");

    const cid = resolveSharedSessionId(payload);
    if (cid && check.transcriptPath) {
      appendJsonlSafe(sessionsPath, { conversationId: cid, transcriptPath: check.transcriptPath, lastSeenAt: nowMs });
    }
    if (!policy.auto) {
      maybeCompactSessionsFile(sessionsPath, policy, {
        lockPath: path.join(dataDir, ".consolidate-lock"),
        nowMs,
        isAlive: opts.isAlive ?? defaultIsProcessAlive,
      });
      return { action: "recorded", reason: "auto_disabled", output: {} };
    }
    return evaluateStopGates({ wsRoot: check.wsRoot, dataDir, sessionsPath, policy, nowMs, opts });
  } catch {
    return { action: "error", output: {} };
  }
}

function formatFindingsPart(digest) {
  const findingsCount = Array.isArray(digest?.findings) ? digest.findings.length : 0;
  if (findingsCount <= 0) return "";
  const breakdown = Object.entries(digest?.countsByType || {})
    .filter(([, n]) => n > 0)
    .map(([k, n]) => `${n} ${k}`)
    .join(", ");
  const suffix = findingsCount === 1 ? "" : "s";
  return `${findingsCount} drift finding${suffix}${breakdown ? ` (${breakdown})` : ""}`;
}

function resolveSummaryActionHint(twoBrain) {
  if (twoBrain?.managed && twoBrain?.delegated) {
    return "Run /dream (or `2brain sleep run --mode staged`) to review and consolidate via 2brain.";
  }
  return "Run /dream to review and consolidate project memory.";
}

function formatSessionsPart(digest) {
  const newSessions = Number(digest?.delta?.sessionsWithNewSteps) || 0;
  return newSessions > 0 ? `${newSessions} new session${newSessions === 1 ? "" : "s"} in delta` : "";
}

function formatSummaryLine(digest, twoBrain) {
  const parts = [formatFindingsPart(digest), formatSessionsPart(digest)].filter(Boolean);
  const version = digest?.pluginVersion || PLUGIN_VERSION;
  return `[Dream agy-dream@${version}] ${parts.join("; ")} (evidence only — verify against live files). ${resolveSummaryActionHint(twoBrain)}`;
}

function buildInjectOutput(message) {
  return { injectSteps: [{ systemMessage: { systemMessage: message } }] };
}

function isDigestActionable(digest, policy) {
  if (!digest || digest.surfaced === true) return false;
  if (Array.isArray(digest.findings) && digest.findings.length > 0) return true;
  if ((Number(digest.delta?.sessionsWithNewSteps) || 0) >= policy.minSessions) return true;
  if ((Number(digest.delta?.checkpointCount) || 0) >= policy.minCheckpoints) return true;
  return Array.isArray(digest.delta?.negativeConstraints) && digest.delta.negativeConstraints.length > 0;
}

function resolveSkipReason(digest) {
  if (!digest) return "no_digest";
  return digest.surfaced === true ? "already_surfaced" : "zero_signal";
}

function buildSessionStartOutcome(ctx, recallLine) {
  if (!isDigestActionable(ctx.digest, ctx.policy)) {
    if (recallLine) return { action: "recalled", output: buildInjectOutput(recallLine) };
    return { action: "skip", reason: resolveSkipReason(ctx.digest), output: {} };
  }
  writeFileAtomic(ctx.digestPath, `${JSON.stringify({ ...ctx.digest, surfaced: true }, null, 2)}\n`);
  const digestLine = formatSummaryLine(ctx.digest, ctx.twoBrain);
  const message = recallLine ? `${digestLine}\n${recallLine}` : digestLine;
  return { action: "surfaced", output: buildInjectOutput(message) };
}

function prepareSessionStartContext(payload, opts) {
  if (isSubagentPayload(payload)) return { skip: { action: "skip", reason: "subagent", output: {} } };
  const wsRoot = resolveWorkspaceRoot(payload);
  if (!wsRoot) return { skip: { action: "skip", reason: "no_workspace", output: {} } };
  const env = opts.env ?? process.env;
  const policy = opts.policy ?? loadPolicy(wsRoot, env, { homeDir: opts.homeDir });
  const dataDir = opts.dataDir ?? resolveWorkspaceDataDir(wsRoot, env);
  const digestPath = path.join(dataDir, "dream-digest.json");
  const twoBrain = detect2brainRepo(wsRoot, { policy, env });
  return { skip: null, wsRoot, env, policy, digestPath, digest: readJsonFileSafe(digestPath), twoBrain };
}

export function handleSessionStart(payload, opts = {}) {
  try {
    const ctx = prepareSessionStartContext(payload, opts);
    if (ctx.skip) return ctx.skip;
    const recallLine = collectSessionRecall(ctx.wsRoot, ctx.policy, opts);
    return buildSessionStartOutcome(ctx, recallLine);
  } catch {
    return { action: "error", output: {} };
  }
}

export async function handleSessionStartAsync(payload, opts = {}) {
  try {
    const ctx = prepareSessionStartContext(payload, opts);
    if (ctx.skip) return ctx.skip;
    const recallLine = await collectSessionRecallAsync(ctx.wsRoot, ctx.policy, { ...opts, env: ctx.env });
    return buildSessionStartOutcome(ctx, recallLine);
  } catch {
    return { action: "error", output: {} };
  }
}

function pauseAndDestroyStdin() {
  try {
    process.stdin.pause();
    process.stdin.destroy();
  } catch {}
}

function appendBoundedChunk(state, chunk, maxBytes, finish) {
  if (state.settled) return;
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
  if (state.total + buf.length >= maxBytes) {
    const remain = maxBytes - state.total;
    if (remain > 0) state.chunks.push(buf.subarray(0, remain));
    state.total = maxBytes;
    pauseAndDestroyStdin();
    finish();
    return;
  }
  state.chunks.push(buf);
  state.total += buf.length;
}

function readBoundedStdinAsync(maxBytes = MAX_STDIN_BYTES) {
  return new Promise((resolve) => {
    const state = { chunks: [], total: 0, settled: false };
    const finish = () => {
      if (state.settled) return;
      state.settled = true;
      resolve(state.chunks.length > 0 ? stripBom(Buffer.concat(state.chunks).toString("utf8")) : "");
    };
    try {
      process.stdin.on("data", (chunk) => appendBoundedChunk(state, chunk, maxBytes, finish));
      process.stdin.once("end", finish);
      process.stdin.once("error", finish);
      process.stdin.resume();
    } catch {
      finish();
    }
  });
}

function isParentAlive(startPpid) {
  if (process.ppid !== startPpid) return false;
  try {
    process.kill(startPpid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function startWatchdogHardTimer(deadlineMs) {
  const timer = setTimeout(
    () => {
      try {
        process.stdout.write("{}");
      } catch {}
      process.exit(0);
    },
    Math.max(500, deadlineMs),
  );
  timer.unref?.();
  return timer;
}

function startParentDeathPoll(startPpid) {
  if (!Number.isInteger(startPpid) || startPpid <= 1) return null;
  const timer = setInterval(() => {
    if (!isParentAlive(startPpid)) process.exit(0);
  }, 2_000);
  timer.unref?.();
  return timer;
}

function installHookWatchdog(deadlineMs = 2_800) {
  const hardTimer = startWatchdogHardTimer(deadlineMs);
  const pollTimer = startParentDeathPoll(process.ppid);
  return () => {
    clearTimeout(hardTimer);
    if (pollTimer) clearInterval(pollTimer);
  };
}

async function readStdinPayloadAsync() {
  try {
    const raw = (await readBoundedStdinAsync()).trim();
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export async function runCli(mode = process.argv[2] || "session-start") {
  const stopWatchdog = installHookWatchdog(mode === "stop" ? 4_000 : 4_500);
  try {
    const payload = await readStdinPayloadAsync();
    const res = mode === "stop" ? handleStop(payload) : await handleSessionStartAsync(payload);
    process.stdout.write(JSON.stringify(res?.output ?? {}));
  } catch {
    process.stdout.write("{}");
  } finally {
    stopWatchdog();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli();
}
