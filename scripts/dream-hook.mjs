// agy-dream — thin lifecycle hooks (Stop gated detached trigger + SessionStart read-only notifier).
// Always fails open with "{}" and completes in <5ms on gated/idle turns.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { rerankSessionRecallCandidates } from "./dream-decision.mjs";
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
  resolveCeDocsRoot,
  resolveCompactTranscriptPath,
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

const MAX_CHECKPOINT_SCAN_BYTES = 2 * 1024 * 1024;

function summarizePendingSessions(sessionsPath, sinceMs) {
  const rows = readJsonlSafe(sessionsPath);
  const latestById = new Map();
  let newStops = 0;
  for (const row of rows) {
    const cid = typeof row?.conversationId === "string" ? row.conversationId.trim() : "";
    if (!cid) continue;
    const seen = Number(row.lastSeenAt) || 0;
    if (seen > sinceMs) newStops += 1;
    const tp = typeof row?.transcriptPath === "string" ? row.transcriptPath.trim() : "";
    const prev = latestById.get(cid);
    if (!prev || seen >= prev.lastSeenAt) {
      latestById.set(cid, { conversationId: cid, transcriptPath: tp, lastSeenAt: seen });
    }
  }
  const pendingSessions = [];
  for (const entry of latestById.values()) {
    if (entry.lastSeenAt > sinceMs) pendingSessions.push(entry);
  }
  return { uniqueCids: pendingSessions.length, newStops, pendingSessions };
}

function countPendingCheckpoints(pendingSessions, dataDir, target) {
  if (target <= 0 || pendingSessions.length === 0) return 0;
  const cursor = readJsonFileSafe(path.join(dataDir, "cursor.json")) || {};
  let total = 0;
  for (const sess of pendingSessions) {
    if (total >= target) break;
    const effPath = resolveCompactTranscriptPath(sess.transcriptPath);
    if (!effPath || !fs.existsSync(effPath)) continue;
    try {
      const st = fs.statSync(effPath);
      if (!st.isFile() || st.size === 0) continue;
      const rawCur = cursor?.[sess.conversationId];
      const prevStep = Number.isInteger(rawCur?.step) ? rawCur.step : Number.isInteger(rawCur) ? rawCur : -1;
      const prevOffset = Number.isInteger(rawCur?.offset) && rawCur.offset >= 0 ? rawCur.offset : 0;
      const prevSource = typeof rawCur?.source === "string" ? rawCur.source : "";
      const effBase = path.basename(effPath).toLowerCase();
      const switchedSource = effPath !== sess.transcriptPath && prevSource !== effBase;
      const reset = !switchedSource && prevOffset > st.size;
      const baseStep = reset ? -1 : prevStep;
      const rawStart = switchedSource || reset ? 0 : prevOffset;
      if (rawStart >= st.size) continue;

      const bytesToRead = Math.min(st.size - rawStart, MAX_CHECKPOINT_SCAN_BYTES);
      const readStart = st.size - bytesToRead;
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
      let text = buf.subarray(0, bytesRead).toString("utf8");
      if (readStart > rawStart) {
        const firstNl = text.indexOf("\n");
        text = firstNl >= 0 ? text.slice(firstNl + 1) : "";
      }
      for (const line of text.split(/\r?\n/)) {
        if (!line.includes("CHECKPOINT")) continue;
        let ev;
        try {
          ev = JSON.parse(stripBom(line).trim());
        } catch {
          continue;
        }
        if (ev?.type !== "CHECKPOINT") continue;
        if (typeof ev.step_index === "number" && ev.step_index <= baseStep) continue;
        total += 1;
        if (total >= target) break;
      }
    } catch {
      // fail open
    }
  }
  return total;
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
    if (!wsRoot || !fs.existsSync(wsRoot)) {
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
          compactSessionsJsonl(sessionsPath, policy.maxSessionsRetained, { pruneMissing: true });
        }
      } catch {
        // fail open
      }
      return { action: "recorded", reason: "auto_disabled", output: {} };
    }

    // Composite trigger (Letta-style):
    //   (newStops >= minStops) OR (newCheckpoints >= minCheckpoints)
    //   OR (uniqueCids >= minSessions AND elapsedMs >= minHours)
    // Time gate reads `.last-consolidated` (updated only on commit), never active `.consolidate-lock`.
    const lastConsolidatedAt = readLastConsolidatedAt(dataDir);
    const minIntervalMs = policy.minHours * 3_600_000;
    const withinTimeGate = lastConsolidatedAt > 0 && nowMs - lastConsolidatedAt < minIntervalMs;

    const scanStampPath = path.join(dataDir, ".scan-stamp");
    const lastScanMs = readStampMs(scanStampPath);
    if (lastScanMs > 0 && nowMs - lastScanMs < policy.scanThrottleMs) {
      return { action: "gate_closed", reason: withinTimeGate ? "time_gate" : "scan_throttle", output: {} };
    }

    const { uniqueCids, newStops, pendingSessions } = summarizePendingSessions(sessionsPath, lastConsolidatedAt);
    let trigger = "";
    let newCheckpoints = 0;
    if (!withinTimeGate && uniqueCids >= policy.minSessions) {
      trigger = "sessions";
    } else if (newStops >= policy.minStops) {
      trigger = "stops";
    } else {
      newCheckpoints = countPendingCheckpoints(pendingSessions, dataDir, policy.minCheckpoints);
      if (newCheckpoints >= policy.minCheckpoints) {
        trigger = "checkpoints";
      }
    }

    if (!trigger) {
      touchStamp(scanStampPath, nowMs);
      return {
        action: "gate_closed",
        reason: withinTimeGate ? "time_gate" : "session_gate",
        pending: uniqueCids,
        newStops,
        newCheckpoints,
        output: {},
      };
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
    return { action: "dispatched", pending: uniqueCids, newStops, newCheckpoints, trigger, output: {} };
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

const RECALL_SCAN_BUDGET_MS = process.platform === "win32" ? 900 : 180;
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

const TRIVIAL_DIRTY_FILE_RE =
  /(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|cargo\.lock|poetry\.lock|uv\.lock|composer\.lock|gemfile\.lock|bun\.lockb?|\.ds_store|thumbs\.db)$/i;
const TRIVIAL_DIRTY_EXT_RE =
  /\.(?:min\.js|min\.css|map|png|jpe?g|webp|gif|ico|svg|bmp|woff2?|ttf|eot|pdf|zip|tar|gz|tgz|br|zst|mp4|mp3|wav)$/i;

function isTrivialDirtyPath(relPath) {
  const norm = String(relPath || "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .trim();
  if (!norm) return true;
  return TRIVIAL_DIRTY_FILE_RE.test(norm) || TRIVIAL_DIRTY_EXT_RE.test(norm);
}

/**
 * Deterministic `when2call` prefilter deciding whether `SessionStart` semantic rerank
 * (`gemini-decision-2`) is warranted or can be skipped (`0ms / $0`).
 */
export function shouldInvokeRecallRerank({
  dirtyPaths = [],
  matched = [],
  matchedTotal = matched.length,
  exactGlobMatches = 0,
  allNotes = [],
  maxItems = 3,
} = {}) {
  if (!Array.isArray(allNotes) || allNotes.length === 0 || !Array.isArray(dirtyPaths) || dirtyPaths.length === 0) {
    return { invoke: false, reason: "no_candidates" };
  }
  if (dirtyPaths.every((dp) => isTrivialDirtyPath(dp))) {
    return { invoke: false, reason: "trivial_dirty_paths" };
  }
  if (exactGlobMatches >= maxItems) {
    return { invoke: false, reason: "exact_glob_quota_met" };
  }
  if (matchedTotal <= maxItems && matchedTotal >= allNotes.length) {
    return { invoke: false, reason: "all_notes_already_matched" };
  }
  return { invoke: true, reason: "ambiguous_candidates" };
}

/**
 * Pack recall items within a strict UTF-8 byte budget, reserving room for a ` (+N more)`
 * overflow footer whenever items are omitted by `maxBytes` or `extraOverflow`.
 */
export function packRecallEntries(items, maxBytes, prefix, extraOverflow = 0) {
  if (!Array.isArray(items) || items.length === 0) return "";
  const extra = Math.max(0, Math.floor(Number(extraOverflow) || 0));
  const prefixBytes = Buffer.byteLength(prefix, "utf8");
  if (prefixBytes >= maxBytes) return "";

  const chosen = [];
  let usedBytes = prefixBytes;
  let skippedByBudget = 0;

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const sep = chosen.length === 0 ? "" : "; ";
    const addBytes = Buffer.byteLength(`${sep}${item}`, "utf8");
    const remainingAfter = items.length - 1 - i + skippedByBudget + extra;
    const footerReserve = remainingAfter > 0 ? Buffer.byteLength(` (+${remainingAfter} more)`, "utf8") : 0;
    if (usedBytes + addBytes + footerReserve <= maxBytes) {
      chosen.push(item);
      usedBytes += addBytes;
    } else {
      skippedByBudget += 1;
    }
  }

  if (chosen.length === 0) return "";
  const totalOmitted = skippedByBudget + extra;
  let out = `${prefix}${chosen.join("; ")}`;
  if (totalOmitted > 0) {
    const footer = ` (+${totalOmitted} more)`;
    if (Buffer.byteLength(`${out}${footer}`, "utf8") <= maxBytes) {
      out += footer;
    }
  }
  return out;
}

function formatRecallOutput(matches, maxBytes, extraOverflow = 0) {
  if (matches.length === 0) return "";
  const prefix = `[Dream Recall agy-dream@${PLUGIN_VERSION} — evidence only, verify against live files] Relevant notes: `;
  return packRecallEntries(matches, maxBytes, prefix, extraOverflow);
}

function collectRecallCandidates(wsRoot, policy, opts = {}) {
  if (!policy?.recallOnSessionStart) {
    return { dirtyPaths: [], matched: [], matchedTotal: 0, exactGlobMatches: 0, allNotes: [] };
  }
  const ceDocsRoot = resolveCeDocsRoot(wsRoot);
  const solutionDirs = [path.join(wsRoot, "docs", "solutions")];
  const adrDirs = [path.join(wsRoot, "docs", "adr")];
  if (ceDocsRoot) {
    const ceSol = path.join(wsRoot, ceDocsRoot, "solutions");
    if (path.resolve(ceSol) !== path.resolve(solutionDirs[0])) solutionDirs.push(ceSol);
    const ceAdr = path.join(wsRoot, ceDocsRoot, "adr");
    if (path.resolve(ceAdr) !== path.resolve(adrDirs[0])) adrDirs.push(ceAdr);
  }
  const existingSolutionDirs = solutionDirs.filter((d) => fs.existsSync(d));
  const existingAdrDirs = adrDirs.filter((d) => fs.existsSync(d));
  if (existingSolutionDirs.length === 0 && existingAdrDirs.length === 0) {
    return { dirtyPaths: [], matched: [], matchedTotal: 0, exactGlobMatches: 0, allNotes: [] };
  }

  const deadline = Date.now() + (opts.budgetMs ?? RECALL_SCAN_BUDGET_MS);
  const dirtyPaths = Array.isArray(opts.dirtyPaths) ? opts.dirtyPaths : getDirtyPaths(wsRoot, deadline - Date.now());
  if (dirtyPaths.length === 0) {
    return { dirtyPaths: [], matched: [], matchedTotal: 0, exactGlobMatches: 0, allNotes: [] };
  }

  const candidates = [];
  const seenFiles = new Set();
  for (const dir of existingSolutionDirs) {
    for (const f of listSolutionFiles(dir)) {
      const resolved = path.resolve(f);
      if (seenFiles.has(resolved)) continue;
      seenFiles.add(resolved);
      candidates.push({ file: f, isAdr: false });
    }
  }
  for (const dir of existingAdrDirs) {
    for (const f of listSolutionFiles(dir)) {
      const resolved = path.resolve(f);
      if (seenFiles.has(resolved)) continue;
      seenFiles.add(resolved);
      candidates.push({ file: f, isAdr: true });
    }
  }
  if (candidates.length === 0) {
    return { dirtyPaths, matched: [], matchedTotal: 0, exactGlobMatches: 0, allNotes: [] };
  }

  const selfSkipPrefixes = [...existingSolutionDirs, ...existingAdrDirs].map(
    (d) => `${path.relative(wsRoot, d).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()}/`,
  );

  const maxItems = policy.recallMaxItems ?? 3;
  const matched = [];
  let matchedTotal = 0;
  let exactGlobMatches = 0;
  const matchedNotes = [];
  const otherNotes = [];

  for (const { file: absFile, isAdr } of candidates) {
    if (Date.now() > deadline) break;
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
    let matchedViaGlob = false;
    for (const dp of dirtyPaths) {
      const normDp = dp.replace(/\\/g, "/").replace(/^\.\//, "");
      const normDpLower = normDp.toLowerCase();
      if (normDp === relSol || selfSkipPrefixes.some((pfx) => normDpLower.startsWith(pfx))) continue;
      if (meta.pathGlobs.some((g) => globMatchesPath(g, normDp))) {
        matchedBy = dp;
        matchedViaGlob = true;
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

    const buildNoteSummary = () => {
      const body = raw
        .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "")
        .replace(/\s+/g, " ")
        .trim();
      return { relPath: relSol, title: meta.title, tags: meta.tags, summary: body.slice(0, 180) };
    };

    if (matchedBy) {
      matchedTotal += 1;
      if (matchedViaGlob) exactGlobMatches += 1;
      if (matched.length < maxItems) {
        matched.push(`${relSol} ("${meta.title.slice(0, 72)}" — matches ${matchedBy})`);
      }
      if (matchedNotes.length < 12) matchedNotes.push(buildNoteSummary());
    } else if (otherNotes.length < 12) {
      otherNotes.push(buildNoteSummary());
    }
  }

  const nonSelfDirty = dirtyPaths.filter((dp) => {
    const normDpLower = dp.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
    return !selfSkipPrefixes.some((pfx) => normDpLower.startsWith(pfx));
  });
  const allNotes = [...matchedNotes, ...otherNotes].slice(0, 12);

  return { dirtyPaths: nonSelfDirty, matched, matchedTotal, exactGlobMatches, allNotes };
}

/**
 * Zero-MCP path-matched SessionStart recall over verified `docs/solutions/*.md`
 * and `docs/adr/*.md` matching currently dirty git files (bounded by bytes, items, and time budget).
 */
export function collectSessionRecall(wsRoot, policy, opts = {}) {
  const { matched, matchedTotal } = collectRecallCandidates(wsRoot, policy, opts);
  return formatRecallOutput(matched, policy?.recallMaxBytes ?? 600, Math.max(0, matchedTotal - matched.length));
}

/**
 * Opt-in async SessionStart recall with `gemini-decision-2` semantic re-ranking
 * (`AGY_DREAM_RECALL_RERANK=on` or `decision.json` `dreamTriage.recallRerank: true`).
 * Applies deterministic `when2call` prefilter first and always fails open to path-matched recall.
 */
export async function collectSessionRecallAsync(wsRoot, policy, opts = {}) {
  const scanStartedAt = Date.now();
  const { dirtyPaths, matched, matchedTotal, exactGlobMatches, allNotes } = collectRecallCandidates(
    wsRoot,
    policy,
    opts,
  );
  const scanElapsedMs = Date.now() - scanStartedAt;
  const maxBytes = policy?.recallMaxBytes ?? 600;
  const maxItems = policy?.recallMaxItems ?? 3;
  const deterministicOverflow = Math.max(0, matchedTotal - matched.length);
  if (!policy?.decisionRecallRerank) {
    return formatRecallOutput(matched, maxBytes, deterministicOverflow);
  }
  const gate = shouldInvokeRecallRerank({ dirtyPaths, matched, matchedTotal, exactGlobMatches, allNotes, maxItems });
  if (!gate.invoke) {
    return formatRecallOutput(matched, maxBytes, deterministicOverflow);
  }
  const boundedTimeoutMs = Math.min(policy.decisionRecallTimeoutMs ?? 1_500, Math.max(300, 3_000 - scanElapsedMs));
  const rerank = await rerankSessionRecallCandidates(allNotes, dirtyPaths, {
    env: opts.env ?? process.env,
    homeDir: opts.homeDir,
    apiKeyEnv: policy.decisionApiKeyEnv,
    apiKeyEnvFile: policy.decisionApiKeyEnvFile,
    model: policy.decisionModel,
    timeoutMs: boundedTimeoutMs,
    fetchFn: opts.fetchFn,
  });
  if (!rerank.ok || !Array.isArray(rerank.ranked) || rerank.ranked.length === 0) {
    return formatRecallOutput(matched, maxBytes, deterministicOverflow);
  }
  const shownRanked = rerank.ranked.slice(0, maxItems);
  const semanticLines = shownRanked.map(
    (n) => `${n.relPath} ("${n.title.slice(0, 72)}" — semantic p=${n.pRelevant.toFixed(2)})`,
  );
  const semanticOverflow = Math.max(0, rerank.ranked.length - shownRanked.length);
  return formatRecallOutput(semanticLines, maxBytes, semanticOverflow);
}

function buildSessionStartOutcome(digestPath, digest, policy, recallLine) {
  const hasUnreadDigest = Boolean(digest && digest.surfaced !== true);
  const findingsCount = Array.isArray(digest?.findings) ? digest.findings.length : 0;
  const newSessions = Number(digest?.delta?.sessionsWithNewSteps) || 0;
  const checkpointCount = Number(digest?.delta?.checkpointCount) || 0;
  const negCount = Array.isArray(digest?.delta?.negativeConstraints) ? digest.delta.negativeConstraints.length : 0;
  const digestActionable =
    hasUnreadDigest &&
    (findingsCount > 0 ||
      newSessions >= policy.minSessions ||
      checkpointCount >= policy.minCheckpoints ||
      negCount > 0);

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
    const policy = opts.policy ?? loadPolicy(wsRoot, env, { homeDir: opts.homeDir });
    const dataDir = opts.dataDir ?? resolveWorkspaceDataDir(wsRoot, env);
    const digestPath = path.join(dataDir, "dream-digest.json");
    const digest = readJsonFileSafe(digestPath);
    const recallLine = collectSessionRecall(wsRoot, policy, opts);
    return buildSessionStartOutcome(digestPath, digest, policy, recallLine);
  } catch {
    return { action: "error", output: {} };
  }
}

export async function handleSessionStartAsync(payload, opts = {}) {
  try {
    if (isSubagentPayload(payload)) {
      return { action: "skip", reason: "subagent", output: {} };
    }
    const wsRoot = resolveWorkspaceRoot(payload);
    if (!wsRoot) {
      return { action: "skip", reason: "no_workspace", output: {} };
    }

    const env = opts.env ?? process.env;
    const policy = opts.policy ?? loadPolicy(wsRoot, env, { homeDir: opts.homeDir });
    const dataDir = opts.dataDir ?? resolveWorkspaceDataDir(wsRoot, env);
    const digestPath = path.join(dataDir, "dream-digest.json");
    const digest = readJsonFileSafe(digestPath);
    const recallLine = await collectSessionRecallAsync(wsRoot, policy, { ...opts, env });
    return buildSessionStartOutcome(digestPath, digest, policy, recallLine);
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
  const stopWatchdog = installHookWatchdog(mode === "stop" ? 2_800 : 4_200);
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
