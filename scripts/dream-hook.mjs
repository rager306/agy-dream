// agy-dream — thin lifecycle hooks (Stop gated detached trigger + SessionStart read-only notifier).
// Always fails open with "{}" and completes in <5ms on gated/idle turns.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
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
  resolveWorkspaceDataDir,
  resolveWorkspaceRoot,
  stripBom,
  writeFileAtomic,
} from "./dream-lib.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_SCRIPT = path.join(HERE, "dream-audit.mjs");
const PLUGIN_VERSION = readPluginVersion(import.meta.url);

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

function countPendingSessions(sessionsPath, sinceMs) {
  const rows = readJsonlSafe(sessionsPath);
  const latestById = new Map();
  for (const row of rows) {
    const cid = typeof row?.conversationId === "string" ? row.conversationId.trim() : "";
    if (!cid) continue;
    const seen = Number(row.lastSeenAt) || 0;
    const prev = latestById.get(cid) || 0;
    if (seen > prev) latestById.set(cid, seen);
  }
  let count = 0;
  for (const seen of latestById.values()) {
    if (seen > sinceMs) count += 1;
  }
  return count;
}

function defaultSpawnWorker(wsRoot, dataDir) {
  const child = spawn(
    process.execPath,
    [AUDIT_SCRIPT, "audit", "--worker", "--workspace", wsRoot, "--data-dir", dataDir],
    {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    },
  );
  child.unref();
}

/**
 * Stop Hook Gate FSM:
 * IDLE -> REJECT(subagent|no_workspace) | APPEND_SESSION(sessions.jsonl)
 * -> GATE_CHECK(auto|time(.last-consolidated)|scan_throttle|sessions|lock) -> DISPATCH_DETACHED -> {}
 */
export function handleStop(payload, opts = {}) {
  try {
    if (isSubagentPayload(payload)) {
      return { action: "skip", reason: "subagent", output: {} };
    }
    const transcriptPath = typeof payload?.transcriptPath === "string" ? payload.transcriptPath.trim() : "";
    if (transcriptPath && isSubagentTranscript(transcriptPath)) {
      return { action: "skip", reason: "subagent", output: {} };
    }
    const wsRoot = resolveWorkspaceRoot(payload);
    if (!wsRoot) {
      return { action: "skip", reason: "no_workspace", output: {} };
    }

    const env = opts.env ?? process.env;
    const nowMs = opts.nowMs ?? Date.now();
    const policy = opts.policy ?? loadPolicy(wsRoot, env);
    const dataDir = opts.dataDir ?? resolveWorkspaceDataDir(wsRoot, env);
    const sessionsPath = path.join(dataDir, "sessions.jsonl");

    const cid = typeof payload?.conversationId === "string" ? payload.conversationId.trim() : "";
    if (cid && transcriptPath) {
      appendJsonlSafe(sessionsPath, { conversationId: cid, transcriptPath, lastSeenAt: nowMs });
    }

    if (!policy.auto) {
      try {
        if (fs.existsSync(sessionsPath) && fs.statSync(sessionsPath).size > 32 * 1024) {
          compactSessionsJsonl(sessionsPath, policy.maxSessionsRetained);
        }
      } catch {
        // fail open
      }
      return { action: "recorded", reason: "auto_disabled", output: {} };
    }

    // Time gate reads `.last-consolidated` (updated only on commit), never active `.consolidate-lock`
    const lastConsolidatedAt = readLastConsolidatedAt(dataDir);
    const minIntervalMs = policy.minHours * 3_600_000;
    if (lastConsolidatedAt > 0 && nowMs - lastConsolidatedAt < minIntervalMs) {
      return { action: "gate_closed", reason: "time_gate", output: {} };
    }

    const scanStampPath = path.join(dataDir, ".scan-stamp");
    const lastScanMs = readStampMs(scanStampPath);
    if (lastScanMs > 0 && nowMs - lastScanMs < policy.scanThrottleMs) {
      return { action: "gate_closed", reason: "scan_throttle", output: {} };
    }

    const pending = countPendingSessions(sessionsPath, lastConsolidatedAt);
    if (pending < policy.minSessions) {
      touchStamp(scanStampPath, nowMs);
      return { action: "gate_closed", reason: "session_gate", pending, output: {} };
    }

    const lockPath = path.join(dataDir, ".consolidate-lock");
    const isAlive = opts.isAlive ?? defaultIsProcessAlive;
    if (isLockHeld(lockPath, nowMs, policy.lockStaleMs, isAlive)) {
      return { action: "gate_closed", reason: "lock_held", output: {} };
    }

    // Touch scan stamp before spawning to prevent rapid Stop bursts from launching duplicate workers
    touchStamp(scanStampPath, nowMs);
    const spawnWorker = opts.spawnWorker ?? defaultSpawnWorker;
    spawnWorker(wsRoot, dataDir);
    return { action: "dispatched", pending, output: {} };
  } catch {
    return { action: "error", output: {} };
  }
}

function formatSummaryLine(digest) {
  const findingsCount = Array.isArray(digest?.findings) ? digest.findings.length : 0;
  const byType = digest?.countsByType || {};
  const breakdown = Object.entries(byType)
    .filter(([, n]) => n > 0)
    .map(([k, n]) => `${n} ${k}`)
    .join(", ");
  const newSessions = Number(digest?.delta?.sessionsWithNewSteps) || 0;

  const parts = [];
  if (findingsCount > 0) {
    parts.push(`${findingsCount} drift finding${findingsCount === 1 ? "" : "s"}${breakdown ? ` (${breakdown})` : ""}`);
  }
  if (newSessions > 0) {
    parts.push(`${newSessions} new session${newSessions === 1 ? "" : "s"} in delta`);
  }
  const version = digest?.pluginVersion || PLUGIN_VERSION;
  return `[Dream agy-dream@${version}] ${parts.join("; ")} (evidence only — verify against live files). Run /dream to review and consolidate project memory.`;
}

/**
 * SessionStart Notifier FSM (read-only, <5ms):
 * Surfaces at most one concise injectSteps hint for an unread actionable digest.
 */
export function handleSessionStart(payload, opts = {}) {
  try {
    if (isSubagentPayload(payload)) {
      return { action: "skip", reason: "subagent", output: {} };
    }
    const wsRoot = resolveWorkspaceRoot(payload);
    if (!wsRoot) {
      return { action: "skip", reason: "no_workspace", output: {} };
    }

    const env = opts.env ?? process.env;
    const policy = opts.policy ?? loadPolicy(wsRoot, env);
    const dataDir = opts.dataDir ?? resolveWorkspaceDataDir(wsRoot, env);
    const digestPath = path.join(dataDir, "dream-digest.json");
    const digest = readJsonFileSafe(digestPath);
    if (!digest || digest.surfaced === true) {
      return { action: "skip", reason: digest ? "already_surfaced" : "no_digest", output: {} };
    }

    const findingsCount = Array.isArray(digest.findings) ? digest.findings.length : 0;
    const newSessions = Number(digest?.delta?.sessionsWithNewSteps) || 0;
    if (findingsCount === 0 && newSessions < policy.minSessions) {
      return { action: "skip", reason: "zero_signal", output: {} };
    }

    writeFileAtomic(digestPath, `${JSON.stringify({ ...digest, surfaced: true }, null, 2)}\n`);
    const message = formatSummaryLine(digest);
    return {
      action: "surfaced",
      output: {
        injectSteps: [
          {
            systemMessage: {
              systemMessage: message,
            },
          },
        ],
      },
    };
  } catch {
    return { action: "error", output: {} };
  }
}

function readStdinPayload() {
  try {
    const raw = stripBom(fs.readFileSync(0, "utf8")).trim();
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function runCli(mode = process.argv[2] || "session-start") {
  try {
    const payload = readStdinPayload();
    const res = mode === "stop" ? handleStop(payload) : handleSessionStart(payload);
    process.stdout.write(JSON.stringify(res?.output ?? {}));
  } catch {
    process.stdout.write("{}");
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli();
}
