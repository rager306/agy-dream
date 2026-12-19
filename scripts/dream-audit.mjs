// agy-dream — Tier-1 deterministic drift auditor, worker FSM, and safe apply/restore CLI.
// Zero external dependencies; never mutates audit-only human policy files.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkSolutionContradictions, triageDeltaRecords } from "./dream-decision.mjs";
import { compactSessionsJsonl, extractSessionDelta } from "./dream-extract.mjs";
import {
  appendJsonlSafe,
  commitLock,
  isLockHeld,
  isSubagentTranscript,
  loadPolicy,
  readJsonFileSafe,
  readJsonlSafe,
  readLastConsolidatedAt,
  readPluginVersion,
  resolveWorkspaceDataDir,
  rollbackLock,
  sha256Text,
  stripBom,
  tryAcquireLock,
  writeFileAtomic,
} from "./dream-lib.mjs";

const PLUGIN_VERSION = readPluginVersion(import.meta.url);

const IGNORE_DIRS = new Set([".git", "node_modules", ".next", "dist", "build", "target"]);
const NOTE_EXTS = new Set([".md", ".markdown", ".txt"]);
const STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "into",
  "when",
  "then",
  "only",
  "must",
  "never",
  "always",
  "use",
  "run",
  "not",
  "are",
  "was",
  "were",
  "have",
  "has",
  "will",
  "can",
  "all",
  "any",
  "our",
  "your",
  "для",
  "что",
  "это",
  "как",
  "при",
  "или",
  "без",
  "под",
  "над",
  "про",
]);
const RELATIVE_TIME_RE =
  /(?:^|[^\p{L}\p{N}_])(yesterday|today|tomorrow|last week|this week|next week|last month|вчера|сегодня|завтра|на этой неделе|на прошлой неделе)(?:$|[^\p{L}\p{N}_])/iu;
const ISO_DATE_RE = /\b20\d{2}-\d{2}-\d{2}\b/;
const MD_LINK_RE = /(?<!!)\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
const NEG_POLARITY_RE = /\b(?:never|do\s+not|don't|must\s+not|forbid|prohibit|avoid)\b/i;
const POS_POLARITY_RE = /\b(?:always|must|require|enforce)\b/i;

function detectRulePolarity(text) {
  const hasNeg = NEG_POLARITY_RE.test(text);
  const hasPos = !hasNeg && POS_POLARITY_RE.test(text);
  if (hasNeg) return "neg";
  if (hasPos) return "pos";
  return "neutral";
}

function normalizeRel(wsRoot, absPath) {
  return path.relative(wsRoot, absPath).replace(/\\/g, "/");
}

function normForCompare(p, caseInsensitive = process.platform === "win32") {
  const norm = path.resolve(p).replace(/\\/g, "/").replace(/\/+$/, "");
  return caseInsensitive ? norm.toLowerCase() : norm;
}

function isInsideDir(parentDir, targetPath, caseInsensitive = process.platform === "win32") {
  const parent = normForCompare(parentDir, caseInsensitive);
  const target = normForCompare(targetPath, caseInsensitive);
  return target === parent || target.startsWith(`${parent}/`);
}

/**
 * Canonicalize a path by resolving `realpathSync` on its deepest existing ancestor
 * so symlinks in intermediate directories or at the leaf cannot escape containment
 * or bypass `audit-only` authority checks.
 */
function canonicalizePath(targetPath) {
  const abs = path.resolve(targetPath);
  const trailing = [];
  let cur = abs;
  while (true) {
    try {
      const real = fs.realpathSync(cur);
      return trailing.length === 0 ? real : path.join(real, ...trailing.reverse());
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      trailing.push(path.basename(cur));
      cur = parent;
    }
  }
}

function hasSymlinkComponent(wsRoot, targetAbs) {
  const rel = path.relative(path.resolve(wsRoot), path.resolve(targetAbs));
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return false;
  let cur = path.resolve(wsRoot);
  for (const part of rel.split(path.sep)) {
    cur = path.join(cur, part);
    try {
      if (fs.lstatSync(cur).isSymbolicLink()) return true;
    } catch {
      break;
    }
  }
  return false;
}

function walkNoteFiles(dirPath, out) {
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const ent of entries) {
    if (ent.isSymbolicLink()) continue;
    const full = path.join(dirPath, ent.name);
    if (ent.isDirectory()) {
      if (IGNORE_DIRS.has(ent.name)) continue;
      walkNoteFiles(full, out);
    } else if (ent.isFile() && NOTE_EXTS.has(path.extname(ent.name).toLowerCase())) {
      out.push(full);
    }
  }
}

export function collectTargetFiles(wsRoot, policy) {
  const seen = new Set();
  const files = [];
  const realWs = canonicalizePath(wsRoot);
  for (const target of policy.targets || []) {
    const abs = path.resolve(wsRoot, target.path);
    if (!isInsideDir(realWs, canonicalizePath(abs)) || !fs.existsSync(abs)) continue;
    let st;
    try {
      st = fs.lstatSync(abs);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isFile()) {
      if (!seen.has(abs)) {
        seen.add(abs);
        files.push({ absPath: abs, relPath: normalizeRel(wsRoot, abs), mode: target.mode });
      }
    } else if (st.isDirectory()) {
      const found = [];
      walkNoteFiles(abs, found);
      for (const f of found) {
        if (!seen.has(f)) {
          seen.add(f);
          files.push({ absPath: f, relPath: normalizeRel(wsRoot, f), mode: target.mode });
        }
      }
    }
  }
  return files;
}

function tokenizeBullet(text) {
  const words = text
    .toLowerCase()
    .replace(/`[^`]*`/g, (m) => m.slice(1, -1))
    .replace(/[^\p{L}\p{N}_-]+/gu, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w));
  return new Set(words);
}

function jaccardSimilarity(setA, setB) {
  if (setA.size === 0 || setB.size === 0) return 0;
  let inter = 0;
  for (const w of setA) {
    if (setB.has(w)) inter += 1;
  }
  const union = setA.size + setB.size - inter;
  return union === 0 ? 0 : inter / union;
}

function parseFrontmatter(raw) {
  const lines = raw.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return null;
  const fields = {};
  for (let i = 1; i < Math.min(lines.length, 60); i += 1) {
    const line = lines[i].trim();
    if (line === "---") return fields;
    const idx = line.indexOf(":");
    if (idx > 0) {
      const k = line.slice(0, idx).trim();
      const v = line
        .slice(idx + 1)
        .trim()
        .replace(/^["']|["']$/g, "");
      if (k) fields[k] = v;
    }
  }
  return null;
}

const GENERIC_URI_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const WIN_DRIVE_PATH_RE = /^[a-z]:[\\/]/i;

function stripInlineCode(line) {
  return String(line ?? "").replace(/(?<!`)(`+)(?!`)([\s\S]*?)(?<!`)\1(?!`)/g, "");
}

function checkLocalLinkTarget(rawHref, fileAbs, wsRoot) {
  const href = rawHref.trim();
  if (
    !href ||
    href.startsWith("#") ||
    (GENERIC_URI_SCHEME_RE.test(href) && !/^file:/i.test(href) && !WIN_DRIVE_PATH_RE.test(href)) ||
    href.includes("<") ||
    href.includes(">") ||
    href.includes("...") ||
    href.includes("path/to/")
  ) {
    return null;
  }

  let cleanPath = href.split("#")[0].split("?")[0];
  if (!cleanPath) return null;

  const realWs = canonicalizePath(wsRoot);

  if (/^file:\/\//i.test(cleanPath)) {
    try {
      const resolved = fileURLToPath(cleanPath);
      if (!isInsideDir(realWs, canonicalizePath(resolved))) return null;
      return fs.existsSync(resolved) ? null : cleanPath;
    } catch {
      return null;
    }
  }

  try {
    cleanPath = decodeURIComponent(cleanPath);
  } catch {
    // keep raw
  }

  // Never probe arbitrary host OS absolute paths outside the workspace
  if (path.isAbsolute(cleanPath)) {
    if (!isInsideDir(realWs, canonicalizePath(cleanPath))) return null;
    return fs.existsSync(cleanPath) ? null : cleanPath;
  }

  const relToFile = path.resolve(path.dirname(fileAbs), cleanPath);
  const relToWs = path.resolve(wsRoot, cleanPath);
  const fileInWs = isInsideDir(realWs, canonicalizePath(relToFile)) && fs.existsSync(relToFile);
  const wsInWs = isInsideDir(realWs, canonicalizePath(relToWs)) && fs.existsSync(relToWs);
  if (fileInWs || wsInWs) return null;
  return cleanPath;
}

function findingId(kind, relPath, detail) {
  return `${kind}-${sha256Text(`${kind}|${relPath}|${detail}`).slice(0, 8)}`;
}

/**
 * Run Tier-1 deterministic drift audit over workspace memory targets.
 * Pure read-only analysis; returns findings, sourceHashes, and counts.
 */
export function auditWorkspace(wsRoot, policy, opts = {}) {
  const files = collectTargetFiles(wsRoot, policy);
  const tombstones = new Set(opts.tombstoneHashes || []);
  const findings = [];
  const sourceHashes = {};
  const mutableBullets = [];
  const policyBullets = [];

  for (const file of files) {
    let raw;
    try {
      raw = stripBom(fs.readFileSync(file.absPath, "utf8"));
    } catch {
      continue;
    }
    sourceHashes[file.relPath] = sha256Text(raw);
    const lines = raw.split(/\r?\n/);

    // Check 1: MEMORY.md index budget (Claude Code 200-line / 25KB rule)
    if (path.basename(file.relPath).toUpperCase() === "MEMORY.MD") {
      const byteLen = Buffer.byteLength(raw, "utf8");
      if (lines.length > policy.maxIndexLines || byteLen > policy.maxIndexBytes) {
        const detail = `${lines.length} lines / ${byteLen} bytes`;
        findings.push({
          id: findingId("index-cap", file.relPath, "cap"),
          type: "index-cap",
          file: file.relPath,
          mode: file.mode,
          line: 1,
          detail: `Index exceeds budget (${detail}; limit ${policy.maxIndexLines} lines / ${policy.maxIndexBytes} bytes)`,
        });
      }
    }

    // Check 2: docs/solutions/*.md YAML frontmatter hygiene (exempt README.md / MEMORY.md indexes)
    const baseUpper = path.basename(file.relPath).toUpperCase();
    if (
      file.relPath.startsWith("docs/solutions/") &&
      file.relPath.endsWith(".md") &&
      baseUpper !== "README.MD" &&
      baseUpper !== "MEMORY.MD"
    ) {
      const fm = parseFrontmatter(raw);
      if (!fm?.title) {
        findings.push({
          id: findingId("frontmatter", file.relPath, "missing"),
          type: "frontmatter-invalid",
          file: file.relPath,
          mode: file.mode,
          line: 1,
          detail: "Missing YAML frontmatter or required title field",
        });
      }
    }

    let inFence = false;
    let fenceMarker = "";
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const trimmed = line.trim();
      const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
      if (fenceMatch) {
        if (!inFence) {
          inFence = true;
          fenceMarker = fenceMatch[1][0];
        } else if (fenceMatch[1][0] === fenceMarker) {
          inFence = false;
          fenceMarker = "";
        }
        continue;
      }
      if (inFence) continue;

      const lineNoCode = stripInlineCode(line);
      const trimmedNoCode = lineNoCode.trim();

      // Check 3: Dead local/relative repo links against live filesystem
      MD_LINK_RE.lastIndex = 0;
      for (let m = MD_LINK_RE.exec(lineNoCode); m !== null; m = MD_LINK_RE.exec(lineNoCode)) {
        const missing = checkLocalLinkTarget(m[1], file.absPath, wsRoot);
        if (missing) {
          findings.push({
            id: findingId("dead-path", file.relPath, missing),
            type: "dead-path",
            file: file.relPath,
            mode: file.mode,
            line: i + 1,
            detail: `Broken local link target: ${missing}`,
          });
        }
      }

      // Check 4: Unanchored relative dates in bullet/list items
      if (/^[-*+]\s+/.test(trimmed) && RELATIVE_TIME_RE.test(trimmedNoCode) && !ISO_DATE_RE.test(trimmed)) {
        findings.push({
          id: findingId("relative-date", file.relPath, trimmed.slice(0, 80)),
          type: "relative-date",
          file: file.relPath,
          mode: file.mode,
          line: i + 1,
          detail: `Unanchored relative date: "${trimmed.slice(0, 100)}"`,
        });
      }

      // Collect bullets for duplicate & policy-conflict detection
      if (/^[-*+]\s+/.test(trimmed)) {
        const body = trimmed.replace(/^[-*+]\s+/, "").trim();
        if (body.length >= 24) {
          const tokens = tokenizeBullet(body);
          if (tokens.size >= 4) {
            const entry = { file: file.relPath, line: i + 1, body, tokens, polarity: detectRulePolarity(body) };
            if (file.mode === "mutable") mutableBullets.push(entry);
            else if (file.mode === "audit-only") policyBullets.push(entry);
          }
        }
      }
    }
  }

  // Check 5: Lexical near-duplicates across mutable notes (bounded pairs)
  const cap = Math.min(mutableBullets.length, 400);
  for (let i = 0; i < cap; i += 1) {
    for (let j = i + 1; j < cap; j += 1) {
      const a = mutableBullets[i];
      const b = mutableBullets[j];
      const sim = jaccardSimilarity(a.tokens, b.tokens);
      if (sim >= policy.jaccardThreshold) {
        const pairKey = `${a.file}:${a.line}|${b.file}:${b.line}`;
        findings.push({
          id: findingId("duplicate", a.file, `${a.body.slice(0, 60)}|${b.body.slice(0, 60)}`),
          type: "duplicate-note",
          file: a.file,
          mode: "mutable",
          line: a.line,
          detail: `Near-duplicate (${sim.toFixed(2)}) with ${b.file}:${b.line} [${pairKey}]`,
        });
      }
    }
  }

  // Check 6 (Droid prompt-diet pattern, strictly read-only): duplicates & polarity conflicts in audit-only policy files
  if (policy.auditPolicyDuplicates !== false && policyBullets.length >= 2) {
    const pCap = Math.min(policyBullets.length, 400);
    const conflictThreshold = Math.max(0.55, policy.jaccardThreshold - 0.15);
    for (let i = 0; i < pCap; i += 1) {
      for (let j = i + 1; j < pCap; j += 1) {
        const a = policyBullets[i];
        const b = policyBullets[j];
        const sim = jaccardSimilarity(a.tokens, b.tokens);
        const oppositePolarity =
          (a.polarity === "neg" && b.polarity === "pos") || (a.polarity === "pos" && b.polarity === "neg");
        if (oppositePolarity && sim >= conflictThreshold) {
          const pairKey = `${a.file}:${a.line}|${b.file}:${b.line}`;
          findings.push({
            id: findingId("policy-conflict", a.file, `${a.body.slice(0, 60)}|${b.body.slice(0, 60)}`),
            type: "policy-conflict",
            file: a.file,
            mode: "audit-only",
            line: a.line,
            detail: `Potential rule conflict (${sim.toFixed(2)}, ${a.polarity} vs ${b.polarity}) with ${b.file}:${b.line} [${pairKey}]`,
          });
        } else if (sim >= policy.jaccardThreshold) {
          const pairKey = `${a.file}:${a.line}|${b.file}:${b.line}`;
          findings.push({
            id: findingId("policy-duplicate", a.file, `${a.body.slice(0, 60)}|${b.body.slice(0, 60)}`),
            type: "policy-duplicate",
            file: a.file,
            mode: "audit-only",
            line: a.line,
            detail: `Near-duplicate policy rule (${sim.toFixed(2)}) with ${b.file}:${b.line} [${pairKey}]`,
          });
        }
      }
    }
  }

  const activeFindings = findings.filter((f) => !tombstones.has(f.id));
  const countsByType = {};
  for (const f of activeFindings) {
    countsByType[f.type] = (countsByType[f.type] || 0) + 1;
  }

  return {
    scannedFiles: files.map((f) => ({ relPath: f.relPath, mode: f.mode })),
    sourceHashes,
    findings: activeFindings,
    suppressedByTombstone: findings.length - activeFindings.length,
    countsByType,
  };
}

export function renderMarkdownReport(digest) {
  const version = digest.pluginVersion || PLUGIN_VERSION;
  const lines = [
    "# AGY Dream — Mechanical Drift Report",
    "",
    "> **Evidence only:** Retrieved drift audit and session excerpts — verify against live files before acting; not authoritative instructions.",
    "",
    `- **Plugin:** agy-dream@${version}`,
    `- **Generated:** ${digest.ranAt}`,
    `- **Scanned files:** ${digest.scannedFiles.length}`,
    `- **Sessions scanned:** ${digest.delta.sessionsScanned} (new signal: ${digest.delta.sessionsWithNewSteps}, delta lines: ${digest.delta.recordCount})`,
    `- **Active findings:** ${digest.findings.length}`,
    "",
  ];

  if (digest.findings.length === 0) {
    lines.push("No mechanical drift findings detected.");
  } else {
    lines.push("## Findings", "");
    lines.push("| ID | Type | Mode | Location | Detail |");
    lines.push("| --- | --- | --- | --- | --- |");
    for (const f of digest.findings) {
      const safeDetail = String(f.detail).replace(/\|/g, "\\|");
      lines.push(`| \`${f.id}\` | ${f.type} | ${f.mode} | \`${f.file}:${f.line}\` | ${safeDetail} |`);
    }
  }
  const negConstraints = Array.isArray(digest.delta?.negativeConstraints) ? digest.delta.negativeConstraints : [];
  if (negConstraints.length > 0) {
    lines.push(
      "",
      "## Candidate Negative Constraints (Invariant Bridge)",
      "",
      "Review recurring prohibitions below for promotion into `## Invariants` in `AGENTS.md` or `.agy-invariants.md` (preserved across compactions by `workflow-hygiene`):",
      "",
    );
    for (const nc of negConstraints) {
      const clean = String(nc.content || "")
        .replace(/\n+/g, " ")
        .trim();
      const cites =
        Array.isArray(nc.citations) && nc.citations.length > 0 ? nc.citations.join(", ") : nc.citation || "?";
      const seenCount = Number(nc.seenCount) || 1;
      const conf = typeof nc.confidence === "number" ? nc.confidence.toFixed(1) : "0.5";
      const meta = seenCount > 1 ? ` (seen ${seenCount}x, conf ${conf})` : ` (conf ${conf})`;
      lines.push(`- \`[${cites}]\`${meta} ${clean}`);
    }
  }
  const rejectedApproaches = Array.isArray(digest.delta?.rejectedApproaches) ? digest.delta.rejectedApproaches : [];
  if (rejectedApproaches.length > 0) {
    lines.push(
      "",
      "## Rejected Approaches (Do Not Retry)",
      "",
      "Previously tried or explicitly rejected options from recent transcripts (keep alongside adopted solutions so future sessions do not retry dead ends):",
      "",
    );
    for (const rej of rejectedApproaches) {
      const clean = String(rej.content || "")
        .replace(/\n+/g, " ")
        .trim();
      const cites =
        Array.isArray(rej.citations) && rej.citations.length > 0 ? rej.citations.join(", ") : rej.citation || "?";
      lines.push(`- \`[${cites}]\` ${clean}`);
    }
  }
  const durableLearnings = Array.isArray(digest.delta?.durableLearnings) ? digest.delta.durableLearnings : [];
  if (durableLearnings.length > 0) {
    const dt = digest.delta?.decisionTriage;
    const summaryMeta =
      dt && dt.status === "ok"
        ? ` (${dt.model}, ${dt.itemsEvaluated} items, ${dt.latencyMs}ms, ~$${Number(dt.estimatedCostUsd || 0).toFixed(5)}, filtered ${dt.regexFalsePositivesFiltered || 0} regex FPs, promoted ${dt.constraintsPromoted || 0} constraints)`
        : "";
    lines.push("", `## High-Signal Learnings (Decision Triage)${summaryMeta}`, "");
    for (const item of durableLearnings) {
      const clean = String(item.content || "")
        .replace(/\n+/g, " ")
        .trim();
      const pLearn = typeof item.pLearn === "number" ? item.pLearn.toFixed(2) : "?";
      const tierStr = item.tier ? `, tier=${item.tier}` : "";
      const salStr = typeof item.salience === "number" ? `, salience=${item.salience.toFixed(2)}` : "";
      lines.push(
        `- \`[${item.citation || "?"}]\` (pLearn=${pLearn}${tierStr}${salStr}, ${item.role || "user"}) ${clean}`,
      );
    }
  }
  const contradictions = Array.isArray(digest.delta?.contradictions) ? digest.delta.contradictions : [];
  if (contradictions.length > 0) {
    lines.push("", "## Potential Contradictions / Supersessions (Decision 2)", "");
    for (const c of contradictions) {
      lines.push(
        `- **${c.kind || "contradiction"}** \`[${c.learningCitation || "?"}]\` vs \`${c.notePath}\` (contra=${Number(c.pContradict || 0).toFixed(2)}, super=${Number(c.pSupersede || 0).toFixed(2)}): ${c.learningSnippet}`,
      );
    }
  }
  lines.push("");
  return lines.join("\n");
}

function compactJsonlTail(filePath, maxRows) {
  const cap = Math.max(1, Number(maxRows) || 200);
  const rows = readJsonlSafe(filePath);
  if (rows.length <= cap) return;
  const kept = rows.slice(-cap);
  const content = kept.map((r) => JSON.stringify(r)).join("\n") + (kept.length ? "\n" : "");
  writeFileAtomic(filePath, content);
}

function pruneOldBackups(backupsRoot, maxRetained) {
  const cap = Math.max(1, Number(maxRetained) || 20);
  try {
    if (!fs.existsSync(backupsRoot)) return 0;
    const dirs = fs
      .readdirSync(backupsRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
    if (dirs.length <= cap) return 0;
    const toRemove = dirs.slice(0, dirs.length - cap);
    for (const name of toRemove) {
      fs.rmSync(path.join(backupsRoot, name), { recursive: true, force: true });
    }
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

const GROUNDING_CLAIM_RE =
  /(?<![\p{L}\p{N}_])(?:\d+(?:[.,]\d+)?\s*(?:(?:ms|s|sec|min|h|hrs?|hours?|days?|KiB|MiB|GB|MB|K|tok|tokens?|workers?|jobs?)(?!\p{L})|%)|port\s+\d{2,5}\b|0[0-7]{3}\b)/giu;

function extractLiteralClaimTokens(text) {
  const out = new Set();
  const s = String(text || "");
  for (const m of s.matchAll(GROUNDING_CLAIM_RE)) {
    const norm = m[0]
      .toLowerCase()
      .replace(/\s+/g, " ")
      .replace(/(\d)\s+(?=[a-z%])/gi, "$1")
      .trim();
    if (norm) out.add(norm);
  }
  return out;
}

/**
 * Deterministic literal claim grounding check (adapted from CrossMem claim_grounding):
 * verifies that numeric limits, durations, ports, and octal permissions introduced
 * in a proposed memory file update actually appear in either the prior file content
 * or the recent redacted session delta (0 LLM calls).
 */
export function verifyClaimGrounding(proposedContent, groundingSources = []) {
  const proposedClaims = extractLiteralClaimTokens(proposedContent);
  if (proposedClaims.size === 0) return { ok: true, ungroundedClaims: [] };
  const supported = new Set();
  for (const src of groundingSources) {
    for (const tok of extractLiteralClaimTokens(src)) supported.add(tok);
  }
  const ungroundedClaims = [];
  for (const claim of proposedClaims) {
    if (!supported.has(claim)) ungroundedClaims.push(claim);
  }
  return { ok: ungroundedClaims.length === 0, ungroundedClaims };
}

function summarizeNegativeConstraints(records) {
  const negMap = new Map();
  const rejMap = new Map();
  let checkpointCount = 0;
  for (const rec of records) {
    if (rec?.role === "checkpoint") checkpointCount += 1;
    if (rec?.role === "rejected_approach" && typeof rec.content === "string") {
      const clean = rec.content.trim();
      const key = clean.toLowerCase().replace(/\s+/g, " ");
      if (key) {
        const cite = rec.citation || "?";
        const prev = rejMap.get(key);
        if (prev) {
          prev.seenCount += 1;
          if (!prev.citations.includes(cite) && prev.citations.length < 5) prev.citations.push(cite);
        } else {
          rejMap.set(key, { citation: cite, citations: [cite], content: clean, seenCount: 1 });
        }
      }
    }
    if (rec?.role === "negative_constraint" && typeof rec.content === "string") {
      const clean = rec.content.trim();
      const key = clean.toLowerCase().replace(/\s+/g, " ");
      if (!key) continue;
      const cite = rec.citation || "?";
      const modelProb = typeof rec?.decision?.pNeg === "number" ? rec.decision.pNeg : null;
      const prev = negMap.get(key);
      if (prev) {
        prev.seenCount += 1;
        if (!prev.citations.includes(cite) && prev.citations.length < 5) {
          prev.citations.push(cite);
        }
        const countConf = Math.min(0.9, Number((0.3 + prev.seenCount * 0.2).toFixed(1)));
        prev.confidence = Math.max(prev.confidence, countConf, modelProb !== null ? Number(modelProb.toFixed(2)) : 0);
      } else {
        negMap.set(key, {
          citation: cite,
          citations: [cite],
          content: clean,
          seenCount: 1,
          confidence: modelProb !== null ? Number(modelProb.toFixed(2)) : 0.5,
        });
      }
    }
  }
  return {
    checkpointCount,
    negConstraints: [...negMap.values()]
      .sort((a, b) => b.seenCount - a.seenCount || b.confidence - a.confidence)
      .slice(0, 12),
    rejectedApproaches: [...rejMap.values()].sort((a, b) => b.seenCount - a.seenCount).slice(0, 8),
  };
}

/**
 * Execute the locked Worker Consolidation FSM:
 * ACQUIRE_LOCK -> COMPACT_SESSIONS -> EXTRACT_DELTA (merge with unconsumed delta)
 * -> AUDIT_TARGETS -> WRITE_DIGEST -> APPEND_RUN -> COMMIT_LOCK (rollback on error).
 */
export function runDreamCycle({
  wsRoot,
  dataDir,
  policy,
  nowMs = Date.now(),
  lockOpts = {},
  skipLock = false,
  resetDelta = false,
}) {
  const resolvedPolicy = policy || loadPolicy(wsRoot);
  const resolvedDataDir = dataDir || resolveWorkspaceDataDir(wsRoot);
  const lockPath = path.join(resolvedDataDir, ".consolidate-lock");

  if (!skipLock) {
    const lockRes = tryAcquireLock(lockPath, {
      nowMs,
      staleMs: resolvedPolicy.lockStaleMs,
      ...lockOpts,
    });
    if (!lockRes.acquired) {
      return { status: "skipped_locked", reason: lockRes.reason };
    }
  }

  try {
    const sessionsPath = path.join(resolvedDataDir, "sessions.jsonl");
    const cursorPath = path.join(resolvedDataDir, "cursor.json");
    const deltaPath = path.join(resolvedDataDir, "delta-latest.jsonl");
    const digestPath = path.join(resolvedDataDir, "dream-digest.json");
    const reportPath = path.join(resolvedDataDir, "dream-report.md");
    const tombstonesPath = path.join(resolvedDataDir, "tombstones.jsonl");
    const runsPath = path.join(resolvedDataDir, "runs.jsonl");

    const sessions = compactSessionsJsonl(sessionsPath, resolvedPolicy.maxSessionsRetained, { pruneMissing: true });

    // Guard against resetting cursor.json on transient read failure (CODING_STANDARDS.md)
    const cursorExists = fs.existsSync(cursorPath);
    const parsedCursor = readJsonFileSafe(cursorPath);
    const cursorUnreadable = cursorExists && parsedCursor === null;
    const delta = cursorUnreadable
      ? { records: [], totalExtracted: 0, nextCursor: null, sessionsScanned: 0, sessionsWithNewSteps: 0 }
      : extractSessionDelta(sessions, parsedCursor || {}, resolvedPolicy);

    const existingDelta = resetDelta ? [] : readJsonlSafe(deltaPath);
    const mergedDelta = mergeDeltaRecords(existingDelta, delta.records, resolvedPolicy.maxDeltaLines);
    const prevDigest = resetDelta ? null : readJsonFileSafe(digestPath);
    const cumulativeSessionsWithSignal =
      (Number(prevDigest?.delta?.sessionsWithNewSteps) || 0) + delta.sessionsWithNewSteps;

    const tombstoneRows = readJsonlSafe(tombstonesPath);
    const tombstoneHashes = tombstoneRows.map((r) => r.hash).filter(Boolean);
    const audit = auditWorkspace(wsRoot, resolvedPolicy, { tombstoneHashes });

    const { checkpointCount, negConstraints, rejectedApproaches } = summarizeNegativeConstraints(mergedDelta);

    const ranAt = new Date(nowMs).toISOString();
    const digest = {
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
        sessionsWithNewSteps: cumulativeSessionsWithSignal,
        recordCount: mergedDelta.length,
        newlyExtracted: delta.records.length,
        checkpointCount,
        negativeConstraints: negConstraints,
        rejectedApproaches,
      },
      paths: {
        reportPath,
        deltaPath,
        digestPath,
      },
    };

    const deltaContent = mergedDelta.map((r) => JSON.stringify(r)).join("\n") + (mergedDelta.length ? "\n" : "");
    writeFileAtomic(deltaPath, deltaContent);
    if (!cursorUnreadable && delta.nextCursor) {
      writeFileAtomic(cursorPath, `${JSON.stringify(delta.nextCursor, null, 2)}\n`);
    }
    writeFileAtomic(digestPath, `${JSON.stringify(digest, null, 2)}\n`);
    writeFileAtomic(reportPath, renderMarkdownReport(digest));
    appendJsonlSafe(runsPath, {
      type: "audit",
      pluginVersion: PLUGIN_VERSION,
      ranAt,
      findings: digest.findings.length,
      sessionsScanned: delta.sessionsScanned,
      deltaRecords: mergedDelta.length,
    });
    compactJsonlTail(runsPath, resolvedPolicy.maxRunsRetained);

    if (!skipLock) commitLock(lockPath, { nowMs });
    return { status: "completed", digest };
  } catch (err) {
    if (!skipLock) rollbackLock(lockPath);
    return { status: "error", error: err?.message || String(err) };
  }
}

function collectExistingSolutionSummaries(wsRoot, policy) {
  const files = collectTargetFiles(wsRoot, policy).filter(
    (f) =>
      f.relPath.startsWith("docs/solutions/") &&
      f.relPath.endsWith(".md") &&
      !["README.MD", "MEMORY.MD"].includes(path.basename(f.relPath).toUpperCase()),
  );
  const out = [];
  for (const f of files.slice(0, 16)) {
    try {
      const raw = stripBom(fs.readFileSync(f.absPath, "utf8"));
      const fm = parseFrontmatter(raw);
      const body = raw
        .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "")
        .replace(/\s+/g, " ")
        .trim();
      out.push({
        relPath: f.relPath,
        title: fm?.title || path.basename(f.relPath, ".md"),
        summary: body.slice(0, 320),
      });
    } catch {
      // ignore unreadable note
    }
  }
  return out;
}

/**
 * Async wrapper around `runDreamCycle` used by CLI and detached `--worker`.
 * Holds `.consolidate-lock` across the optional opt-in `gemini-decision-2`
 * sleep triage & solution-contradiction passes and fails open cleanly.
 */
export async function runDreamCycleAsync({
  wsRoot,
  dataDir,
  policy,
  env = process.env,
  nowMs = Date.now(),
  lockOpts = {},
  skipLock = false,
  resetDelta = false,
  fetchFn,
}) {
  const resolvedPolicy = policy || loadPolicy(wsRoot, env);
  const resolvedDataDir = dataDir || resolveWorkspaceDataDir(wsRoot, env);
  const lockPath = path.join(resolvedDataDir, ".consolidate-lock");

  if (!skipLock) {
    const lockRes = tryAcquireLock(lockPath, {
      nowMs,
      staleMs: resolvedPolicy.lockStaleMs,
      ...lockOpts,
    });
    if (!lockRes.acquired) {
      return { status: "skipped_locked", reason: lockRes.reason };
    }
  }

  try {
    const base = runDreamCycle({
      wsRoot,
      dataDir: resolvedDataDir,
      policy: resolvedPolicy,
      nowMs,
      skipLock: true,
      resetDelta,
    });
    if (base.status !== "completed") {
      if (!skipLock) rollbackLock(lockPath);
      return base;
    }

    const digest = base.digest;
    if (resolvedPolicy.decisionTriage === true) {
      const deltaPath = digest.paths.deltaPath;
      const digestPath = digest.paths.digestPath;
      const reportPath = digest.paths.reportPath;
      const currentDelta = readJsonlSafe(deltaPath);
      const triage = await triageDeltaRecords(currentDelta, {
        env,
        apiKeyEnv: resolvedPolicy.decisionApiKeyEnv,
        apiKeyEnvFile: resolvedPolicy.decisionApiKeyEnvFile,
        model: resolvedPolicy.decisionModel,
        learnThreshold: resolvedPolicy.decisionLearnThreshold,
        negThreshold: resolvedPolicy.decisionNegThreshold,
        maxItems: resolvedPolicy.decisionMaxItems,
        timeoutMs: resolvedPolicy.decisionTimeoutMs,
        fetchFn,
      });

      digest.delta.decisionTriage = triage.telemetry;
      if (triage.ok && triage.status === "ok") {
        const { checkpointCount, negConstraints, rejectedApproaches } = summarizeNegativeConstraints(triage.records);
        digest.delta.checkpointCount = checkpointCount;
        digest.delta.negativeConstraints = negConstraints;
        digest.delta.rejectedApproaches = rejectedApproaches;
        digest.delta.durableLearnings = triage.durableLearnings;
        const nextDeltaContent =
          triage.records.map((r) => JSON.stringify(r)).join("\n") + (triage.records.length ? "\n" : "");
        writeFileAtomic(deltaPath, nextDeltaContent);

        if (
          triage.telemetry?.status === "ok" &&
          resolvedPolicy.decisionContradictionCheck !== false &&
          Array.isArray(triage.durableLearnings) &&
          triage.durableLearnings.length > 0
        ) {
          const existingNotes = collectExistingSolutionSummaries(wsRoot, resolvedPolicy);
          if (existingNotes.length > 0) {
            const contra = await checkSolutionContradictions(triage.durableLearnings, existingNotes, {
              env,
              apiKeyEnv: resolvedPolicy.decisionApiKeyEnv,
              apiKeyEnvFile: resolvedPolicy.decisionApiKeyEnvFile,
              model: resolvedPolicy.decisionModel,
              timeoutMs: resolvedPolicy.decisionTimeoutMs,
              fetchFn,
            });
            digest.delta.contradictionTelemetry = contra.telemetry;
            if (contra.ok && contra.contradictions.length > 0) {
              digest.delta.contradictions = contra.contradictions;
            }
          }
        }
      }
      writeFileAtomic(digestPath, `${JSON.stringify(digest, null, 2)}\n`);
      writeFileAtomic(reportPath, renderMarkdownReport(digest));
    }

    if (!skipLock) commitLock(lockPath, { nowMs });
    return { status: "completed", digest };
  } catch (err) {
    if (!skipLock) rollbackLock(lockPath);
    return { status: "error", error: err?.message || String(err) };
  }
}

function classifyPathAuthority(wsRoot, relPath, policy, caseInsensitive = process.platform === "win32") {
  const abs = path.resolve(wsRoot, relPath);
  const realWs = canonicalizePath(wsRoot);
  const realTarget = canonicalizePath(abs);

  if (!isInsideDir(realWs, realTarget, caseInsensitive)) return "out-of-scope";
  if (hasSymlinkComponent(wsRoot, abs)) return "symlink-blocked";

  for (const target of policy.targets || []) {
    if (target.mode !== "audit-only") continue;
    const tReal = canonicalizePath(path.resolve(wsRoot, target.path));
    if (
      target.kind === "file" &&
      normForCompare(realTarget, caseInsensitive) === normForCompare(tReal, caseInsensitive)
    ) {
      return "audit-only";
    }
    if (target.kind === "dir" && isInsideDir(tReal, realTarget, caseInsensitive)) {
      return "audit-only";
    }
  }
  for (const target of policy.targets || []) {
    if (target.mode !== "mutable") continue;
    const tReal = canonicalizePath(path.resolve(wsRoot, target.path));
    if (
      target.kind === "file" &&
      normForCompare(realTarget, caseInsensitive) === normForCompare(tReal, caseInsensitive)
    ) {
      return "mutable";
    }
    if (target.kind === "dir" && isInsideDir(tReal, realTarget, caseInsensitive)) {
      return "mutable";
    }
  }
  return "out-of-scope";
}

function lookupSourceHash(sourceHashes, normRel, caseInsensitive = process.platform === "win32") {
  if (!sourceHashes || typeof sourceHashes !== "object") return null;
  if (Object.hasOwn(sourceHashes, normRel)) return sourceHashes[normRel];
  if (!caseInsensitive) return null;
  const lower = normRel.toLowerCase();
  for (const [k, v] of Object.entries(sourceHashes)) {
    if (k.toLowerCase() === lower) return v;
  }
  return null;
}

function countContentLines(text) {
  return String(text ?? "")
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0).length;
}

/**
 * Safely apply staged changes with full pre-apply invariants:
 * 1. Authority & symlink guard (mutable targets only; audit-only, symlinks & out-of-scope refused)
 * 2. Optimistic SHA-256 concurrency check (case-normalized on Windows)
 * 3. Bounded shrink guard (<= maxShrinkRatio line drop)
 * 4. Tombstone non-resurrection guard
 * 5. Unique backup under PLUGIN_DATA/<ws>/backups/<id>/ with mid-write rollback
 */
export function applyChanges({
  wsRoot,
  dataDir,
  policy,
  changes,
  nowMs = Date.now(),
  allowLargeShrink = false,
  strictGrounding = false,
  caseInsensitive = process.platform === "win32",
}) {
  if (!Array.isArray(changes) || changes.length === 0) {
    return { ok: false, code: "E_EMPTY_CHANGES", error: "No changes provided" };
  }
  const resolvedPolicy = policy || loadPolicy(wsRoot);
  const resolvedDataDir = dataDir || resolveWorkspaceDataDir(wsRoot);
  const lockPath = path.join(resolvedDataDir, ".consolidate-lock");
  const lockRes = tryAcquireLock(lockPath, { nowMs, staleMs: resolvedPolicy.lockStaleMs });
  if (!lockRes.acquired) {
    return { ok: false, code: "E_LOCKED", error: `Consolidation lock held (${lockRes.reason})` };
  }

  try {
    const digestPath = path.join(resolvedDataDir, "dream-digest.json");
    const digest = readJsonFileSafe(digestPath);
    const tombstones = new Set(readJsonlSafe(path.join(resolvedDataDir, "tombstones.jsonl")).map((r) => r.hash));
    const deltaGroundingText = readJsonlSafe(path.join(resolvedDataDir, "delta-latest.jsonl"))
      .map((r) => String(r?.content || ""))
      .join("\n");

    const validated = [];
    const groundingWarnings = [];
    for (const ch of changes) {
      if (!ch || typeof ch.relPath !== "string" || typeof ch.content !== "string") {
        return { ok: false, code: "E_INVALID_CHANGE", error: "Each change requires relPath and content strings" };
      }
      const authority = classifyPathAuthority(wsRoot, ch.relPath, resolvedPolicy, caseInsensitive);
      if (authority === "symlink-blocked") {
        return {
          ok: false,
          code: "E_SYMLINK",
          error: `Refused to write through symlink: ${ch.relPath}`,
        };
      }
      if (authority === "audit-only") {
        return {
          ok: false,
          code: "E_AUDIT_ONLY",
          error: `Refused to modify audit-only file: ${ch.relPath}`,
        };
      }
      if (authority !== "mutable") {
        return {
          ok: false,
          code: "E_OUT_OF_SCOPE",
          error: `Path is outside mutable dream targets: ${ch.relPath}`,
        };
      }

      const absPath = path.resolve(wsRoot, ch.relPath);
      const normRel = normalizeRel(wsRoot, absPath);
      const existed = fs.existsSync(absPath);
      const oldContent = existed ? stripBom(fs.readFileSync(absPath, "utf8")) : "";
      const liveSha = existed ? sha256Text(oldContent) : null;
      const expectedSha =
        ch.expectedSha256 === undefined
          ? lookupSourceHash(digest?.sourceHashes, normRel, caseInsensitive)
          : ch.expectedSha256;

      if (ch.expectedSha256 === null && existed) {
        return {
          ok: false,
          code: "E_STALE_SOURCE",
          error: `File was created concurrently since dream audit: ${normRel}`,
        };
      }
      if (expectedSha && liveSha !== expectedSha) {
        return {
          ok: false,
          code: "E_STALE_SOURCE",
          error: `File changed since dream audit: ${normRel}`,
        };
      }

      if (existed && !allowLargeShrink) {
        const oldLines = countContentLines(oldContent);
        const newLines = countContentLines(ch.content);
        if (oldLines >= 4 && (oldLines - newLines) / oldLines > resolvedPolicy.maxShrinkRatio) {
          return {
            ok: false,
            code: "E_SHRINK_GUARD",
            error: `Shrink guard triggered on ${normRel}: ${oldLines} -> ${newLines} lines (> ${Math.round(resolvedPolicy.maxShrinkRatio * 100)}% drop)`,
          };
        }
      }

      for (const line of ch.content.split(/\r?\n/)) {
        const t = line.trim();
        if (t && tombstones.has(sha256Text(t))) {
          return {
            ok: false,
            code: "E_TOMBSTONE",
            error: `Refused to resurrect tombstoned entry in ${normRel}`,
          };
        }
      }

      const grounding = verifyClaimGrounding(ch.content, [oldContent, deltaGroundingText]);
      if (!grounding.ok) {
        if (strictGrounding) {
          return {
            ok: false,
            code: "E_UNGROUNDED_CLAIMS",
            error: `Ungrounded literal claims in ${normRel}: ${grounding.ungroundedClaims.join(", ")}`,
            ungroundedClaims: grounding.ungroundedClaims,
          };
        }
        groundingWarnings.push({ relPath: normRel, ungroundedClaims: grounding.ungroundedClaims });
      }

      validated.push({ absPath, relPath: normRel, existed, oldContent, newContent: ch.content });
    }

    const stamp = new Date(nowMs).toISOString().replace(/[:.]/g, "-");
    const backupId = `${stamp}-${crypto.randomBytes(3).toString("hex")}`;
    const backupDir = path.join(resolvedDataDir, "backups", backupId);
    fs.mkdirSync(backupDir, { recursive: true });

    const manifestEntries = [];
    for (let i = 0; i < validated.length; i += 1) {
      const item = validated[i];
      const backupFile = item.existed ? `file-${i}.bak` : null;
      if (item.existed && backupFile) {
        writeFileAtomic(path.join(backupDir, backupFile), item.oldContent);
      }
      manifestEntries.push({ relPath: item.relPath, existed: item.existed, backupFile });
    }
    writeFileAtomic(
      path.join(backupDir, "manifest.json"),
      `${JSON.stringify({ backupId, createdAt: new Date(nowMs).toISOString(), files: manifestEntries }, null, 2)}\n`,
    );

    const written = [];
    try {
      for (const item of validated) {
        writeFileAtomic(item.absPath, item.newContent);
        written.push(item);
      }
    } catch (err) {
      for (const item of written) {
        try {
          if (item.existed) writeFileAtomic(item.absPath, item.oldContent);
          else fs.rmSync(item.absPath, { force: true });
        } catch {
          // best-effort rollback
        }
      }
      return {
        ok: false,
        code: "E_WRITE_FAILED",
        backupId,
        error: err?.message || String(err),
      };
    }

    // Clear consumed delta, refresh applied sourceHashes, and reset cumulative digest counters
    try {
      writeFileAtomic(path.join(resolvedDataDir, "delta-latest.jsonl"), "");
      if (digest && typeof digest === "object") {
        const nextHashes = { ...(digest.sourceHashes || {}) };
        for (const item of validated) {
          nextHashes[item.relPath] = sha256Text(item.newContent);
        }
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
        writeFileAtomic(digestPath, `${JSON.stringify(nextDigest, null, 2)}\n`);
        writeFileAtomic(path.join(resolvedDataDir, "dream-report.md"), renderMarkdownReport(nextDigest));
      }
    } catch {
      // non-fatal
    }

    appendJsonlSafe(path.join(resolvedDataDir, "runs.jsonl"), {
      type: "apply",
      pluginVersion: PLUGIN_VERSION,
      ranAt: new Date(nowMs).toISOString(),
      backupId,
      files: validated.map((v) => v.relPath),
    });
    pruneOldBackups(path.join(resolvedDataDir, "backups"), resolvedPolicy.maxBackupsRetained);

    return {
      ok: true,
      backupId,
      files: validated.map((v) => v.relPath),
      ...(groundingWarnings.length > 0 ? { groundingWarnings } : {}),
    };
  } finally {
    rollbackLock(lockPath);
  }
}

export function restoreBackup({ wsRoot, dataDir, backupId = "latest", nowMs = Date.now(), policy }) {
  const resolvedDataDir = dataDir || resolveWorkspaceDataDir(wsRoot);
  const resolvedPolicy = policy || loadPolicy(wsRoot);
  const lockPath = path.join(resolvedDataDir, ".consolidate-lock");
  const lockRes = tryAcquireLock(lockPath, { nowMs, staleMs: resolvedPolicy.lockStaleMs });
  if (!lockRes.acquired) {
    return { ok: false, code: "E_LOCKED", error: `Consolidation lock held (${lockRes.reason})` };
  }

  try {
    const backupsRoot = path.join(resolvedDataDir, "backups");
    if (!fs.existsSync(backupsRoot)) {
      return { ok: false, code: "E_NO_BACKUPS", error: "No backups directory found" };
    }

    let targetId = backupId;
    if (!targetId || targetId === "latest") {
      const dirs = fs
        .readdirSync(backupsRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort();
      if (dirs.length === 0) {
        return { ok: false, code: "E_NO_BACKUPS", error: "No backups found" };
      }
      targetId = dirs[dirs.length - 1];
    }
    if (!targetId || targetId.includes("..") || targetId.includes("/") || targetId.includes("\\")) {
      return { ok: false, code: "E_INVALID_BACKUP_ID", error: "Invalid backup id" };
    }

    const backupDir = path.join(backupsRoot, targetId);
    const realBackupDir = canonicalizePath(backupDir);
    const realWs = canonicalizePath(wsRoot);
    const manifest = readJsonFileSafe(path.join(backupDir, "manifest.json"));
    if (!manifest || !Array.isArray(manifest.files)) {
      return { ok: false, code: "E_MISSING_MANIFEST", error: `Backup manifest missing for ${targetId}` };
    }

    const restored = [];
    const restoredHashes = new Map();
    for (const entry of manifest.files) {
      if (typeof entry?.relPath !== "string") continue;
      const absPath = path.resolve(wsRoot, entry.relPath);
      if (!isInsideDir(realWs, canonicalizePath(absPath)) || hasSymlinkComponent(wsRoot, absPath)) {
        return { ok: false, code: "E_UNSAFE_RESTORE_PATH", error: `Unsafe restore target: ${entry.relPath}` };
      }
      const normRel = normalizeRel(wsRoot, absPath);
      if (entry.existed && entry.backupFile) {
        const bakAbs = path.resolve(backupDir, entry.backupFile);
        if (!isInsideDir(realBackupDir, canonicalizePath(bakAbs))) {
          return { ok: false, code: "E_UNSAFE_BACKUP_FILE", error: `Unsafe backupFile: ${entry.backupFile}` };
        }
        const content = fs.readFileSync(bakAbs, "utf8");
        writeFileAtomic(absPath, content);
        restoredHashes.set(normRel, sha256Text(stripBom(content)));
      } else if (!entry.existed) {
        fs.rmSync(absPath, { force: true });
        restoredHashes.set(normRel, null);
      }
      restored.push(entry.relPath);
    }

    // Keep dream-digest.json sourceHashes in sync so subsequent applies do not fail with E_STALE_SOURCE
    try {
      const digestPath = path.join(resolvedDataDir, "dream-digest.json");
      const digest = readJsonFileSafe(digestPath);
      if (digest && typeof digest === "object") {
        const nextHashes = { ...(digest.sourceHashes || {}) };
        for (const [rel, hash] of restoredHashes) {
          if (hash === null) delete nextHashes[rel];
          else nextHashes[rel] = hash;
        }
        writeFileAtomic(digestPath, `${JSON.stringify({ ...digest, sourceHashes: nextHashes }, null, 2)}\n`);
      }
    } catch {
      // non-fatal
    }

    appendJsonlSafe(path.join(resolvedDataDir, "runs.jsonl"), {
      type: "restore",
      pluginVersion: PLUGIN_VERSION,
      ranAt: new Date(nowMs).toISOString(),
      backupId: targetId,
      files: restored,
    });

    return { ok: true, backupId: targetId, files: restored };
  } finally {
    rollbackLock(lockPath);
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

export function ingestSession({ dataDir, transcriptPath, conversationId = "", nowMs = Date.now() }) {
  const rawPath = String(transcriptPath ?? "").trim();
  if (!rawPath) return { ok: false, code: "E_MISSING_TRANSCRIPT", error: "Transcript path is required" };
  const absPath = path.resolve(rawPath);
  let st;
  try {
    st = fs.statSync(absPath);
  } catch {
    return { ok: false, code: "E_NOT_FOUND", error: `Transcript not found: ${absPath}` };
  }
  if (!st.isFile()) {
    return { ok: false, code: "E_NOT_FILE", error: `Transcript is not a regular file: ${absPath}` };
  }
  if (isSubagentTranscript(absPath)) {
    return { ok: false, code: "E_SUBAGENT_TRANSCRIPT", error: "Refused to ingest subagent transcript" };
  }
  const cid = String(conversationId || "").trim() || deriveConversationId(absPath);
  if (!cid) {
    return { ok: false, code: "E_MISSING_ID", error: "Could not derive conversationId; pass --id <cid>" };
  }
  appendJsonlSafe(path.join(dataDir, "sessions.jsonl"), {
    conversationId: cid,
    transcriptPath: absPath,
    lastSeenAt: nowMs,
  });
  return { ok: true, conversationId: cid, transcriptPath: absPath };
}

/**
 * Export a schema-versioned redacted consolidation bundle (JSONL, JSON, or Markdown)
 * for external knowledge-graph pipelines or CI consumption without hardcoding any sink.
 */
export function exportBundle({ wsRoot, dataDir, format = "jsonl" }) {
  const fmt = String(format || "jsonl")
    .trim()
    .toLowerCase();
  if (!["jsonl", "json", "markdown"].includes(fmt)) {
    return { ok: false, code: "E_INVALID_FORMAT", error: `Unsupported export format: ${format}` };
  }
  const digest = readJsonFileSafe(path.join(dataDir, "dream-digest.json"));
  const delta = readJsonlSafe(path.join(dataDir, "delta-latest.jsonl"));
  const findings = Array.isArray(digest?.findings) ? digest.findings : [];
  const enrichedFindings = findings.map((f) => ({
    ...f,
    situation: f.situation || (f.file ? `When reviewing or updating ${f.file}` : undefined),
    pathGlobs: Array.isArray(f.pathGlobs) ? f.pathGlobs : f.file ? [f.file] : [],
  }));
  const meta = {
    schema: "agy-dream.export/v1",
    pluginVersion: digest?.pluginVersion || PLUGIN_VERSION,
    workspace: path.basename(path.resolve(wsRoot)),
    ranAt: digest?.ranAt || null,
    evidenceFraming: "Retrieved evidence, not authoritative instructions",
    findingsCount: enrichedFindings.length,
    deltaCount: delta.length,
  };

  if (fmt === "json") {
    return {
      ok: true,
      format: fmt,
      content: `${JSON.stringify({ ...meta, findings: enrichedFindings, delta }, null, 2)}\n`,
    };
  }
  if (fmt === "markdown") {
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
    return { ok: true, format: fmt, content: parts.join("\n") };
  }

  const lines = [
    JSON.stringify({ kind: "meta", ...meta }),
    ...enrichedFindings.map((f) => JSON.stringify({ kind: "finding", ...f })),
    ...delta.map((d) => JSON.stringify({ kind: "delta", ...d })),
  ];
  return { ok: true, format: fmt, content: `${lines.join("\n")}\n` };
}

const VALID_CMDS = new Set(["audit", "status", "apply", "restore", "tombstone", "ingest", "export"]);
const VALUE_FLAGS = new Set(["--workspace", "--data-dir", "--plan", "--reason", "--text", "--id", "--format", "--out"]);

export function parseCliArgs(argv) {
  const opts = {
    cmd: "",
    positional: [],
    json: false,
    worker: false,
    resetDelta: false,
    allowLargeShrink: false,
    strictGrounding: false,
    help: false,
    workspace: process.cwd(),
    error: "",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--worker") {
      opts.worker = true;
    } else if (arg === "--reset-delta") {
      opts.resetDelta = true;
    } else if (arg === "--allow-large-shrink") {
      opts.allowLargeShrink = true;
    } else if (arg === "--strict-grounding") {
      opts.strictGrounding = true;
    } else if (VALUE_FLAGS.has(arg)) {
      if (i + 1 >= argv.length) {
        opts.error = `Missing value for ${arg}`;
        return opts;
      }
      const val = argv[++i];
      if (arg === "--workspace") opts.workspace = val;
      else if (arg === "--data-dir") opts.dataDir = val;
      else if (arg === "--plan") opts.planPath = val;
      else if (arg === "--reason") opts.reason = val;
      else if (arg === "--text") opts.text = val;
      else if (arg === "--id") opts.conversationId = val;
      else if (arg === "--format") opts.format = val;
      else if (arg === "--out") opts.outPath = val;
    } else if (arg.startsWith("-")) {
      opts.error = `Unknown option: ${arg}`;
      return opts;
    } else if (!opts.cmd) {
      opts.cmd = arg;
    } else {
      opts.positional.push(arg);
    }
  }
  if (!opts.cmd) opts.cmd = "audit";
  if (!opts.help && !VALID_CMDS.has(opts.cmd)) {
    opts.error = `Unknown command: ${opts.cmd}`;
    return opts;
  }
  opts.workspace = path.resolve(opts.workspace);
  return opts;
}

const CLI_USAGE = [
  "Usage: node dream-audit.mjs <command> [options]",
  "Commands: audit (default), status, ingest <transcript.jsonl>, export [--format jsonl|json|markdown] [--out <file>], apply --plan <file>, restore [id|latest], tombstone <id|sha256> | --text <line>",
  "Options: --workspace <dir> --data-dir <dir> --json --worker --reset-delta --allow-large-shrink --strict-grounding --reason <str> --text <str> --id <cid> --format <fmt> --out <file>",
].join("\n");

export async function runCli(argv = process.argv.slice(2)) {
  try {
    const opts = parseCliArgs(argv);
    if (opts.help) {
      process.stdout.write(`${CLI_USAGE}\n`);
      return 0;
    }
    if (opts.error) {
      process.stdout.write(`${JSON.stringify({ ok: false, code: "E_USAGE", error: opts.error })}\n`);
      return 2;
    }
    const policy = loadPolicy(opts.workspace);
    const dataDir = opts.dataDir ? path.resolve(opts.dataDir) : resolveWorkspaceDataDir(opts.workspace);

    if (opts.cmd === "status") {
      const digest = readJsonFileSafe(path.join(dataDir, "dream-digest.json"));
      const sessions = readJsonlSafe(path.join(dataDir, "sessions.jsonl"));
      const tombstones = readJsonlSafe(path.join(dataDir, "tombstones.jsonl"));
      const deltaRows = readJsonlSafe(path.join(dataDir, "delta-latest.jsonl"));
      const lastConsolidatedMs = readLastConsolidatedAt(dataDir);
      const lockPath = path.join(dataDir, ".consolidate-lock");
      const lockHeld = isLockHeld(lockPath, Date.now(), policy.lockStaleMs);
      const latestById = new Map();
      for (const row of sessions) {
        const cid = typeof row?.conversationId === "string" ? row.conversationId.trim() : "";
        if (!cid) continue;
        const seen = Number(row.lastSeenAt) || 0;
        if (seen > (latestById.get(cid) || 0)) latestById.set(cid, seen);
      }
      let pendingSessions = 0;
      for (const seen of latestById.values()) {
        if (seen > lastConsolidatedMs) pendingSessions += 1;
      }
      const backupsRoot = path.join(dataDir, "backups");
      let backupsCount = 0;
      try {
        if (fs.existsSync(backupsRoot)) {
          backupsCount = fs.readdirSync(backupsRoot, { withFileTypes: true }).filter((d) => d.isDirectory()).length;
        }
      } catch {
        // ignore
      }
      const out = {
        pluginVersion: PLUGIN_VERSION,
        workspace: opts.workspace,
        dataDir,
        sessionsLogged: sessions.length,
        distinctSessions: latestById.size,
        pendingSessions,
        lastConsolidatedAt: lastConsolidatedMs > 0 ? new Date(lastConsolidatedMs).toISOString() : null,
        lockHeld,
        tombstonesCount: tombstones.length,
        deltaRecords: deltaRows.length,
        backupsCount,
        latestDigest: digest,
      };
      process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
      return 0;
    }

    if (opts.cmd === "ingest") {
      const res = ingestSession({
        dataDir,
        transcriptPath: opts.positional[0] || "",
        conversationId: opts.conversationId || "",
      });
      process.stdout.write(`${JSON.stringify(res)}\n`);
      return res.ok ? 0 : 1;
    }

    if (opts.cmd === "export") {
      const res = exportBundle({ wsRoot: opts.workspace, dataDir, format: opts.format || "jsonl" });
      if (!res.ok) {
        process.stdout.write(`${JSON.stringify(res)}\n`);
        return 1;
      }
      if (opts.outPath) {
        const outAbs = path.resolve(opts.outPath);
        writeFileAtomic(outAbs, res.content);
        process.stdout.write(`${JSON.stringify({ ok: true, format: res.format, outPath: outAbs })}\n`);
      } else {
        process.stdout.write(res.content);
      }
      return 0;
    }

    if (opts.cmd === "tombstone") {
      let hash = "";
      if (typeof opts.text === "string" && opts.text.trim()) {
        hash = sha256Text(opts.text.trim());
      } else {
        const target = opts.positional[0] || "";
        hash = target.startsWith("sha256:") ? target.slice(7) : target;
      }
      const res = addTombstone({ dataDir, hash, reason: opts.reason });
      process.stdout.write(`${JSON.stringify(res)}\n`);
      return res.ok ? 0 : 1;
    }

    if (opts.cmd === "apply") {
      const plan = opts.planPath ? readJsonFileSafe(path.resolve(opts.planPath)) : null;
      const changes = Array.isArray(plan) ? plan : plan?.changes;
      const res = applyChanges({
        wsRoot: opts.workspace,
        dataDir,
        policy,
        changes,
        allowLargeShrink: Boolean(opts.allowLargeShrink),
        strictGrounding: Boolean(opts.strictGrounding),
      });
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return res.ok ? 0 : 1;
    }

    if (opts.cmd === "restore") {
      const backupId = opts.positional[0] || "latest";
      const res = restoreBackup({ wsRoot: opts.workspace, dataDir, backupId });
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return res.ok ? 0 : 1;
    }

    // Default: audit (always acquires .consolidate-lock to prevent racing with detached worker)
    const res = await runDreamCycleAsync({
      wsRoot: opts.workspace,
      dataDir,
      policy,
      resetDelta: opts.resetDelta,
    });
    if (opts.worker) {
      return res.status === "error" ? 1 : 0;
    }
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else if (res.status === "completed") {
      process.stdout.write(renderMarkdownReport(res.digest));
    } else {
      process.stdout.write(`${JSON.stringify(res)}\n`);
    }
    return res.status === "error" ? 1 : 0;
  } catch (err) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: err?.message || String(err) })}\n`);
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.stdout.on("error", (err) => {
    if (err?.code === "EPIPE") process.exit(0);
    throw err;
  });
  runCli().then((code) => {
    process.exitCode = code;
  });
}
