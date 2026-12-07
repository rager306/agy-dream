// agy-dream — thin lifecycle hooks (Stop gated detached trigger + SessionStart read-only notifier).
// Always fails open with "{}" and completes in <5ms on gated/idle turns.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compactSessionsJsonl } from "./dream-extract.mjs";
import {
  appendJsonlSafe,
  defaultIsProcessAlive,
  isLikelyBinaryFile,
  isLockHeld,
  isSubagentPayload,
  isSubagentTranscript,
  isWslUncPath,
  loadPolicy,
  readJsonFileSafe,
  readJsonlSafe,
  readLastConsolidatedAt,
  readPluginVersion,
  resolveSharedSessionId,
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

    const cid = resolveSharedSessionId(payload);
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

const RECALL_SCAN_BUDGET_MS = process.platform === "win32" ? 600 : 180;
const RECALL_MAX_FILES = 40;

function listSolutionFiles(dir, out = []) {
  if (out.length >= RECALL_MAX_FILES || !fs.existsSync(dir)) return out;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const ent of entries) {
    if (out.length >= RECALL_MAX_FILES) break;
    if (ent.isSymbolicLink()) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      listSolutionFiles(full, out);
    } else if (ent.isFile() && ent.name.toLowerCase().endsWith(".md")) {
      const upper = ent.name.toUpperCase();
      if (upper !== "README.MD" && upper !== "MEMORY.MD") out.push(full);
    }
  }
  return out;
}

function parseSolutionMeta(raw) {
  const lines = raw.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return null;
  const meta = { title: "", module: "", pathGlobs: [], tags: [] };
  let activeListKey = "";
  for (let i = 1; i < Math.min(lines.length, 60); i += 1) {
    const trimmed = lines[i].trim();
    if (trimmed === "---") return meta;
    if (/^-\s+/.test(trimmed) && activeListKey) {
      const item = trimmed
        .replace(/^-\s+/, "")
        .trim()
        .replace(/^["']|["']$/g, "");
      if (item) meta[activeListKey].push(item);
      continue;
    }
    activeListKey = "";
    const idx = trimmed.indexOf(":");
    if (idx <= 0) continue;
    const key = trimmed.slice(0, idx).trim();
    const val = trimmed.slice(idx + 1).trim();
    const listKey = key === "pathGlobs" || key === "paths" ? "pathGlobs" : key === "tags" ? "tags" : "";
    if (listKey) {
      if (!val) {
        activeListKey = listKey;
      } else if (val.startsWith("[") && val.endsWith("]")) {
        for (const part of val.slice(1, -1).split(",")) {
          const clean = part.trim().replace(/^["']|["']$/g, "");
          if (clean) meta[listKey].push(clean);
        }
      } else {
        const clean = val.replace(/^["']|["']$/g, "");
        if (clean) meta[listKey].push(clean);
      }
    } else if (key === "title" || key === "module") {
      meta[key] = val.replace(/^["']|["']$/g, "").trim();
    }
  }
  return null;
}

export function globMatchesPath(pattern, relPath) {
  const cleanPat = String(pattern || "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .trim();
  if (!cleanPat) return false;
  const normPath = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (normPath === cleanPat || normPath.startsWith(`${cleanPat.replace(/\/+$/, "")}/`)) return true;
  const collapsed = cleanPat.replace(/\*{2,}/g, "**");
  let reSrc = "";
  for (let i = 0; i < collapsed.length; i += 1) {
    if (collapsed.startsWith("**/", i)) {
      reSrc += "(?:.*/)?";
      i += 2;
    } else if (collapsed.startsWith("**", i)) {
      reSrc += ".*";
      i += 1;
    } else if (collapsed[i] === "*") {
      reSrc += "[^/]*";
    } else if (collapsed[i] === "?") {
      reSrc += "[^/]";
    } else {
      reSrc += collapsed[i].replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  try {
    return new RegExp(`^${reSrc}$`, "i").test(normPath);
  } catch {
    return false;
  }
}

function getDirtyPaths(wsRoot, timeoutMs) {
  if (!wsRoot || (process.platform === "win32" && isWslUncPath(wsRoot))) return [];
  try {
    const res = spawnSync("git", ["-C", wsRoot, "status", "--porcelain"], {
      encoding: "utf8",
      timeout: Math.max(40, timeoutMs),
      windowsHide: true,
    });
    if (res.status !== 0 || res.error || res.signal) return [];
    return String(res.stdout || "")
      .split(/\r?\n/)
      .map((ln) => {
        let p = ln.slice(3).trim();
        const arrowIdx = p.indexOf(" -> ");
        if (arrowIdx >= 0) p = p.slice(arrowIdx + 4).trim();
        return p.replace(/^"(.*)"$/, "$1");
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

const ADR_STOP_TOKENS = new Set([
  "about",
  "after",
  "also",
  "and",
  "before",
  "between",
  "config",
  "core",
  "data",
  "default",
  "docs",
  "file",
  "files",
  "from",
  "into",
  "json",
  "main",
  "more",
  "only",
  "over",
  "plugin",
  "plugins",
  "script",
  "scripts",
  "test",
  "tests",
  "that",
  "this",
  "using",
  "with",
  "yaml",
]);

function parseNoteMeta(raw, filePath, isAdr = false) {
  const fm = parseSolutionMeta(raw);
  if (fm?.title) return fm;
  if (!isAdr) return null;
  const heading = /^#\s+(.+)$/m.exec(raw)?.[1]?.trim() || path.basename(filePath, ".md");
  if (fm && (fm.pathGlobs.length > 0 || fm.module || fm.tags.length > 0)) {
    return { ...fm, title: heading };
  }
  const slugTokens = path
    .basename(filePath, ".md")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 4 && !/^(?:adr|\d+)$/.test(t) && !ADR_STOP_TOKENS.has(t));
  return { title: heading, module: "", pathGlobs: [], tags: slugTokens };
}

/**
 * Zero-MCP path-matched SessionStart recall over verified `docs/solutions/*.md`
 * and `docs/adr/*.md` matching currently dirty git files (bounded by bytes, items, and time budget).
 */
export function collectSessionRecall(wsRoot, policy, opts = {}) {
  if (!policy?.recallOnSessionStart) return "";
  const solutionsDir = path.join(wsRoot, "docs", "solutions");
  const adrDir = path.join(wsRoot, "docs", "adr");
  const hasSolutions = fs.existsSync(solutionsDir);
  const hasAdrs = fs.existsSync(adrDir);
  if (!hasSolutions && !hasAdrs) return "";

  const deadline = Date.now() + (opts.budgetMs ?? RECALL_SCAN_BUDGET_MS);
  const dirtyPaths = Array.isArray(opts.dirtyPaths) ? opts.dirtyPaths : getDirtyPaths(wsRoot, deadline - Date.now());
  if (dirtyPaths.length === 0) return "";

  const candidates = [];
  if (hasSolutions) {
    for (const f of listSolutionFiles(solutionsDir)) candidates.push({ file: f, isAdr: false });
  }
  if (hasAdrs) {
    for (const f of listSolutionFiles(adrDir)) candidates.push({ file: f, isAdr: true });
  }
  if (candidates.length === 0) return "";

  const maxItems = policy.recallMaxItems ?? 3;
  const maxBytes = policy.recallMaxBytes ?? 600;
  const matches = [];

  for (const { file: absFile, isAdr } of candidates) {
    if (matches.length >= maxItems || Date.now() > deadline) break;
    if (isLikelyBinaryFile(absFile)) continue;
    let raw;
    try {
      raw = stripBom(fs.readFileSync(absFile, "utf8"));
    } catch {
      continue;
    }
    const meta = parseNoteMeta(raw, absFile, isAdr);
    if (!meta?.title) continue;

    const relSol = path.relative(wsRoot, absFile).replace(/\\/g, "/");
    let matchedBy = "";
    for (const dp of dirtyPaths) {
      const normDp = dp.replace(/\\/g, "/").replace(/^\.\//, "");
      if (normDp === relSol || /^(?:docs\/adr|docs\/solutions)\//i.test(normDp)) continue;
      if (meta.pathGlobs.some((g) => globMatchesPath(g, normDp))) {
        matchedBy = dp;
        break;
      }
      const segs = normDp.toLowerCase().split(/[\\/._-]+/);
      if (meta.module && segs.includes(meta.module.toLowerCase())) {
        matchedBy = dp;
        break;
      }
      if (meta.tags.some((t) => t.length >= 3 && segs.includes(t.toLowerCase()))) {
        matchedBy = dp;
        break;
      }
    }
    if (!matchedBy) continue;
    matches.push(`${relSol} ("${meta.title.slice(0, 72)}" — matches ${matchedBy})`);
  }

  if (matches.length === 0) return "";
  const prefix = `[Dream Recall agy-dream@${PLUGIN_VERSION} — evidence only, verify against live files] Relevant notes: `;
  let out = prefix;
  let added = 0;
  for (const item of matches) {
    const sep = added === 0 ? "" : "; ";
    if (Buffer.byteLength(`${out}${sep}${item}`, "utf8") > maxBytes) continue;
    out += `${sep}${item}`;
    added += 1;
  }
  return added > 0 ? out : "";
}

/**
 * SessionStart Notifier FSM (read-only, <5ms when idle):
 * Surfaces at most one concise injectSteps hint for an unread actionable digest
 * and/or path-matched recall notes for dirty workspace files.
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

    const recallLine = collectSessionRecall(wsRoot, policy, opts);
    const hasUnreadDigest = Boolean(digest && digest.surfaced !== true);
    const findingsCount = Array.isArray(digest?.findings) ? digest.findings.length : 0;
    const newSessions = Number(digest?.delta?.sessionsWithNewSteps) || 0;
    const digestActionable = hasUnreadDigest && (findingsCount > 0 || newSessions >= policy.minSessions);

    if (!digestActionable) {
      if (recallLine) {
        return {
          action: "recalled",
          output: {
            injectSteps: [
              {
                systemMessage: {
                  systemMessage: recallLine,
                },
              },
            ],
          },
        };
      }
      const skipReason = !digest ? "no_digest" : digest.surfaced === true ? "already_surfaced" : "zero_signal";
      return { action: "skip", reason: skipReason, output: {} };
    }

    writeFileAtomic(digestPath, `${JSON.stringify({ ...digest, surfaced: true }, null, 2)}\n`);
    const digestLine = formatSummaryLine(digest);
    const message = recallLine ? `${digestLine}\n${recallLine}` : digestLine;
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

const MAX_STDIN_BYTES = 2 * 1024 * 1024;

function readBoundedStdinAsync(maxBytes = MAX_STDIN_BYTES) {
  return new Promise((resolve) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve(chunks.length > 0 ? stripBom(Buffer.concat(chunks).toString("utf8")) : "");
    };
    try {
      process.stdin.on("data", (chunk) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
        if (total + buf.length >= maxBytes) {
          const remain = maxBytes - total;
          if (remain > 0) chunks.push(buf.subarray(0, remain));
          total = maxBytes;
          try {
            process.stdin.pause();
            process.stdin.destroy();
          } catch {}
          finish();
          return;
        }
        chunks.push(buf);
        total += buf.length;
      });
      process.stdin.once("end", finish);
      process.stdin.once("error", finish);
      process.stdin.resume();
    } catch {
      finish();
    }
  });
}

function installHookWatchdog(deadlineMs = 2_800) {
  const startPpid = process.ppid;
  const hardTimer = setTimeout(
    () => {
      try {
        process.stdout.write("{}");
      } catch {}
      process.exit(0);
    },
    Math.max(500, deadlineMs),
  );
  hardTimer.unref?.();

  let pollTimer = null;
  if (Number.isInteger(startPpid) && startPpid > 1) {
    pollTimer = setInterval(() => {
      if (process.ppid !== startPpid) process.exit(0);
      try {
        process.kill(startPpid, 0);
      } catch (err) {
        if (err?.code !== "EPERM") process.exit(0);
      }
    }, 2_000);
    pollTimer.unref?.();
  }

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
  const stopWatchdog = installHookWatchdog(2_800);
  try {
    const payload = await readStdinPayloadAsync();
    const res = mode === "stop" ? handleStop(payload) : handleSessionStart(payload);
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
