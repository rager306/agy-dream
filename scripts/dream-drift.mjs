/**
 * Tier-1 deterministic drift audit, Markdown report renderer, literal claim
 * grounding verifier, and negative-constraint / rejected-approach summarizers.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readPluginVersion, sha256Text, stripBom } from "./dream-lib.mjs";
import { canonicalizePath, collectTargetFiles, isInsideDir, parseFrontmatter } from "./dream-paths.mjs";

const PLUGIN_VERSION = readPluginVersion(import.meta.url);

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
const GENERIC_URI_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const WIN_DRIVE_PATH_RE = /^[a-z]:[\\/]/i;
const PLACEHOLDER_TOKENS = ["<", ">", "...", "path/to/"];
const SOLUTION_EXEMPT_NAMES = new Set(["README.MD", "MEMORY.MD"]);
const GROUNDING_CLAIM_RE =
  /(?<![\p{L}\p{N}_])(?:\d+(?:[.,]\d+)?\s*(?:(?:ms|s|sec|min|h|hrs?|hours?|days?|KiB|MiB|GB|MB|K|tok|tokens?|workers?|jobs?)(?!\p{L})|%)|port\s+\d{2,5}\b|0[0-7]{3}\b)/giu;

function detectRulePolarity(text) {
  if (NEG_POLARITY_RE.test(text)) return "neg";
  return POS_POLARITY_RE.test(text) ? "pos" : "neutral";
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

function stripInlineCode(line) {
  return String(line ?? "").replace(/(?<!`)(`+)(?!`)([\s\S]*?)(?<!`)\1(?!`)/g, "");
}

function isNonLocalUri(href) {
  if (!GENERIC_URI_SCHEME_RE.test(href)) return false;
  return !/^file:/i.test(href) && !WIN_DRIVE_PATH_RE.test(href);
}

function isIgnorableHref(href) {
  if (!href) return true;
  if (href.startsWith("#")) return true;
  if (isNonLocalUri(href)) return true;
  return PLACEHOLDER_TOKENS.some((tok) => href.includes(tok));
}

function decodePathSafe(cleanPath) {
  try {
    return decodeURIComponent(cleanPath);
  } catch {
    return cleanPath;
  }
}

function checkFileUriTarget(cleanPath, realWs) {
  try {
    const resolved = fileURLToPath(cleanPath);
    if (!isInsideDir(realWs, canonicalizePath(resolved))) return null;
    return fs.existsSync(resolved) ? null : cleanPath;
  } catch {
    return null;
  }
}

function existsInsideWorkspace(candidatePath, realWs) {
  return isInsideDir(realWs, canonicalizePath(candidatePath)) && fs.existsSync(candidatePath);
}

function checkAbsoluteOrRelativeTarget(cleanPath, fileAbs, wsRoot, realWs) {
  if (path.isAbsolute(cleanPath)) {
    if (!isInsideDir(realWs, canonicalizePath(cleanPath))) return null;
    return fs.existsSync(cleanPath) ? null : cleanPath;
  }
  const relToFile = path.resolve(path.dirname(fileAbs), cleanPath);
  const relToWs = path.resolve(wsRoot, cleanPath);
  if (existsInsideWorkspace(relToFile, realWs) || existsInsideWorkspace(relToWs, realWs)) return null;
  return cleanPath;
}

function checkLocalLinkTarget(rawHref, fileAbs, wsRoot) {
  const href = rawHref.trim();
  if (isIgnorableHref(href)) return null;
  const cleanPath = href.split("#")[0].split("?")[0];
  if (!cleanPath) return null;
  const realWs = canonicalizePath(wsRoot);
  if (/^file:\/\//i.test(cleanPath)) return checkFileUriTarget(cleanPath, realWs);
  return checkAbsoluteOrRelativeTarget(decodePathSafe(cleanPath), fileAbs, wsRoot, realWs);
}

function findingId(kind, relPath, detail) {
  return `${kind}-${sha256Text(`${kind}|${relPath}|${detail}`).slice(0, 8)}`;
}

function makeFinding(type, file, line, detail) {
  const kind = detail.kind || type;
  return {
    id: findingId(kind, file.relPath, detail.idSeed ?? detail.text),
    type,
    file: file.relPath,
    mode: file.mode,
    line,
    detail: detail.text,
  };
}

function checkMemoryIndexBudget(file, raw, lines, ctx) {
  if (path.basename(file.relPath).toUpperCase() !== "MEMORY.MD") return;
  const byteLen = Buffer.byteLength(raw, "utf8");
  if (lines.length <= ctx.policy.maxIndexLines && byteLen <= ctx.policy.maxIndexBytes) return;
  ctx.findings.push(
    makeFinding("index-cap", file, 1, {
      idSeed: "cap",
      text: `Index exceeds budget (${lines.length} lines / ${byteLen} bytes; limit ${ctx.policy.maxIndexLines} lines / ${ctx.policy.maxIndexBytes} bytes)`,
    }),
  );
}

function isSolutionNotePath(relPath) {
  if (!relPath.startsWith("docs/solutions/") || !relPath.endsWith(".md")) return false;
  return !SOLUTION_EXEMPT_NAMES.has(path.basename(relPath).toUpperCase());
}

function checkSolutionFrontmatter(file, raw, findings) {
  if (!isSolutionNotePath(file.relPath)) return;
  const fm = parseFrontmatter(raw);
  if (fm?.title) return;
  findings.push(
    makeFinding("frontmatter-invalid", file, 1, {
      kind: "frontmatter",
      idSeed: "missing",
      text: "Missing YAML frontmatter or required title field",
    }),
  );
}

function updateFenceState(trimmed, fence) {
  const m = /^(`{3,}|~{3,})/.exec(trimmed);
  if (!m) return false;
  if (!fence.inFence) {
    fence.inFence = true;
    fence.marker = m[1][0];
  } else if (m[1][0] === fence.marker) {
    fence.inFence = false;
    fence.marker = "";
  }
  return true;
}

function scanLineLinks(lineNoCode, lineNum, file, ctx) {
  MD_LINK_RE.lastIndex = 0;
  for (let m = MD_LINK_RE.exec(lineNoCode); m !== null; m = MD_LINK_RE.exec(lineNoCode)) {
    const missing = checkLocalLinkTarget(m[1], file.absPath, ctx.wsRoot);
    if (!missing) continue;
    ctx.findings.push(
      makeFinding("dead-path", file, lineNum, {
        idSeed: missing,
        text: `Broken local link target: ${missing}`,
      }),
    );
  }
}

function isUnanchoredRelativeBullet(trimmed, trimmedNoCode) {
  if (!/^[-*+]\s+/.test(trimmed) || ISO_DATE_RE.test(trimmed)) return false;
  return RELATIVE_TIME_RE.test(trimmedNoCode);
}

function collectBulletEntry(trimmed, lineNum, file, buckets) {
  if (!/^[-*+]\s+/.test(trimmed)) return;
  const body = trimmed.replace(/^[-*+]\s+/, "").trim();
  if (body.length < 24) return;
  const tokens = tokenizeBullet(body);
  if (tokens.size < 4) return;
  const entry = { file: file.relPath, line: lineNum, body, tokens, polarity: detectRulePolarity(body) };
  if (file.mode === "mutable") buckets.mutableBullets.push(entry);
  else if (file.mode === "audit-only") buckets.policyBullets.push(entry);
}

function scanFileContentLines(file, lines, wsRoot, state) {
  const fence = { inFence: false, marker: "" };
  const linkCtx = { wsRoot, findings: state.findings };
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (updateFenceState(trimmed, fence) || fence.inFence) continue;

    const lineNoCode = stripInlineCode(line);
    const lineNum = i + 1;
    scanLineLinks(lineNoCode, lineNum, file, linkCtx);
    if (isUnanchoredRelativeBullet(trimmed, lineNoCode.trim())) {
      state.findings.push(
        makeFinding("relative-date", file, lineNum, {
          idSeed: trimmed.slice(0, 80),
          text: `Unanchored relative date: "${trimmed.slice(0, 100)}"`,
        }),
      );
    }
    collectBulletEntry(trimmed, lineNum, file, state);
  }
}

function detectMutableDuplicates(mutableBullets, threshold, findings) {
  const cap = Math.min(mutableBullets.length, 400);
  for (let i = 0; i < cap; i += 1) {
    for (let j = i + 1; j < cap; j += 1) {
      const a = mutableBullets[i];
      const b = mutableBullets[j];
      const sim = jaccardSimilarity(a.tokens, b.tokens);
      if (sim < threshold) continue;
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

function hasOppositePolarity(a, b) {
  if (a.polarity === "neg" && b.polarity === "pos") return true;
  return a.polarity === "pos" && b.polarity === "neg";
}

function makePolicyFinding(type, a, seed, detail) {
  return { id: findingId(type, a.file, seed), type, file: a.file, mode: "audit-only", line: a.line, detail };
}

function evaluatePolicyPair(a, b, policyThreshold, conflictThreshold) {
  const sim = jaccardSimilarity(a.tokens, b.tokens);
  const seed = `${a.body.slice(0, 60)}|${b.body.slice(0, 60)}`;
  const pairKey = `${a.file}:${a.line}|${b.file}:${b.line}`;
  if (hasOppositePolarity(a, b) && sim >= conflictThreshold) {
    return makePolicyFinding(
      "policy-conflict",
      a,
      seed,
      `Potential rule conflict (${sim.toFixed(2)}, ${a.polarity} vs ${b.polarity}) with ${b.file}:${b.line} [${pairKey}]`,
    );
  }
  if (sim >= policyThreshold) {
    return makePolicyFinding(
      "policy-duplicate",
      a,
      seed,
      `Near-duplicate policy rule (${sim.toFixed(2)}) with ${b.file}:${b.line} [${pairKey}]`,
    );
  }
  return null;
}

function detectPolicyDuplicatesAndConflicts(policyBullets, policy, findings) {
  if (policy.auditPolicyDuplicates === false || policyBullets.length < 2) return;
  const pCap = Math.min(policyBullets.length, 400);
  const conflictThreshold = Math.max(0.55, policy.jaccardThreshold - 0.15);
  for (let i = 0; i < pCap; i += 1) {
    for (let j = i + 1; j < pCap; j += 1) {
      const hit = evaluatePolicyPair(policyBullets[i], policyBullets[j], policy.jaccardThreshold, conflictThreshold);
      if (hit) findings.push(hit);
    }
  }
}

function readUtf8OrNull(absPath) {
  try {
    return stripBom(fs.readFileSync(absPath, "utf8"));
  } catch {
    return null;
  }
}

function countFindingsByType(findings) {
  const counts = {};
  for (const f of findings) counts[f.type] = (counts[f.type] || 0) + 1;
  return counts;
}

export function auditWorkspace(wsRoot, policy, opts = {}) {
  const files = collectTargetFiles(wsRoot, policy);
  const tombstones = new Set(opts.tombstoneHashes || []);
  const state = { findings: [], sourceHashes: {}, mutableBullets: [], policyBullets: [] };

  const budgetCtx = { policy, findings: state.findings };
  for (const file of files) {
    const raw = readUtf8OrNull(file.absPath);
    if (raw === null) continue;
    state.sourceHashes[file.relPath] = sha256Text(raw);
    const lines = raw.split(/\r?\n/);
    checkMemoryIndexBudget(file, raw, lines, budgetCtx);
    checkSolutionFrontmatter(file, raw, state.findings);
    scanFileContentLines(file, lines, wsRoot, state);
  }

  detectMutableDuplicates(state.mutableBullets, policy.jaccardThreshold, state.findings);
  detectPolicyDuplicatesAndConflicts(state.policyBullets, policy, state.findings);

  const activeFindings = state.findings.filter((f) => !tombstones.has(f.id));
  return {
    scannedFiles: files.map((f) => ({ relPath: f.relPath, mode: f.mode })),
    sourceHashes: state.sourceHashes,
    findings: activeFindings,
    suppressedByTombstone: state.findings.length - activeFindings.length,
    countsByType: countFindingsByType(activeFindings),
  };
}

function formatCitationsList(item) {
  return Array.isArray(item.citations) && item.citations.length > 0 ? item.citations.join(", ") : item.citation || "?";
}

function flattenText(text) {
  return String(text || "")
    .replace(/\n+/g, " ")
    .trim();
}

function appendFindingsSection(lines, findings) {
  if (findings.length === 0) {
    lines.push("No mechanical drift findings detected.");
    return;
  }
  lines.push("## Findings", "", "| ID | Type | Mode | Location | Detail |", "| --- | --- | --- | --- | --- |");
  for (const f of findings) {
    const safeDetail = String(f.detail).replace(/\|/g, "\\|");
    lines.push(`| \`${f.id}\` | ${f.type} | ${f.mode} | \`${f.file}:${f.line}\` | ${safeDetail} |`);
  }
}

function appendNegativeConstraintsSection(lines, negConstraints) {
  if (!Array.isArray(negConstraints) || negConstraints.length === 0) return;
  lines.push(
    "",
    "## Candidate Negative Constraints (Invariant Bridge)",
    "",
    "Review recurring prohibitions below for promotion into `## Invariants` in `AGENTS.md` or `.agy-invariants.md` (preserved across compactions by `workflow-hygiene`):",
    "",
  );
  for (const nc of negConstraints) {
    const seenCount = Number(nc.seenCount) || 1;
    const conf = typeof nc.confidence === "number" ? nc.confidence.toFixed(1) : "0.5";
    const meta = seenCount > 1 ? ` (seen ${seenCount}x, conf ${conf})` : ` (conf ${conf})`;
    lines.push(`- \`[${formatCitationsList(nc)}]\`${meta} ${flattenText(nc.content)}`);
  }
}

function appendRejectedApproachesSection(lines, rejectedApproaches) {
  if (!Array.isArray(rejectedApproaches) || rejectedApproaches.length === 0) return;
  lines.push(
    "",
    "## Rejected Approaches (Do Not Retry)",
    "",
    "Previously tried or explicitly rejected options from recent transcripts (keep alongside adopted solutions so future sessions do not retry dead ends):",
    "",
  );
  for (const rej of rejectedApproaches) {
    lines.push(`- \`[${formatCitationsList(rej)}]\` ${flattenText(rej.content)}`);
  }
}

function formatDecisionTriageMeta(dt) {
  if (dt?.status !== "ok") return "";
  return ` (${dt.model}, ${dt.itemsEvaluated} items, ${dt.latencyMs}ms, ~$${Number(dt.estimatedCostUsd || 0).toFixed(5)}, filtered ${dt.regexFalsePositivesFiltered || 0} regex FPs, promoted ${dt.constraintsPromoted || 0} constraints)`;
}

function formatDurableLearningLine(item) {
  const pLearn = typeof item.pLearn === "number" ? item.pLearn.toFixed(2) : "?";
  const tierStr = item.tier ? `, tier=${item.tier}` : "";
  const salStr = typeof item.salience === "number" ? `, salience=${item.salience.toFixed(2)}` : "";
  const cite = item.citation || "?";
  const role = item.role || "user";
  return `- \`[${cite}]\` (pLearn=${pLearn}${tierStr}${salStr}, ${role}) ${flattenText(item.content)}`;
}

function appendDurableLearningsSection(lines, delta) {
  const durableLearnings = Array.isArray(delta?.durableLearnings) ? delta.durableLearnings : [];
  if (durableLearnings.length === 0) return;
  lines.push("", `## High-Signal Learnings (Decision Triage)${formatDecisionTriageMeta(delta?.decisionTriage)}`, "");
  for (const item of durableLearnings) {
    lines.push(formatDurableLearningLine(item));
  }
}

function appendContradictionsSection(lines, contradictions) {
  if (!Array.isArray(contradictions) || contradictions.length === 0) return;
  lines.push("", "## Potential Contradictions / Supersessions (Decision 2)", "");
  for (const c of contradictions) {
    lines.push(
      `- **${c.kind || "contradiction"}** \`[${c.learningCitation || "?"}]\` vs \`${c.notePath}\` (contra=${Number(c.pContradict || 0).toFixed(2)}, super=${Number(c.pSupersede || 0).toFixed(2)}): ${c.learningSnippet}`,
    );
  }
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
  appendFindingsSection(lines, digest.findings);
  appendNegativeConstraintsSection(lines, digest.delta?.negativeConstraints);
  appendRejectedApproachesSection(lines, digest.delta?.rejectedApproaches);
  appendDurableLearningsSection(lines, digest.delta);
  appendContradictionsSection(lines, digest.delta?.contradictions);
  lines.push("");
  return lines.join("\n");
}

function extractLiteralClaimTokens(text) {
  const out = new Set();
  for (const m of String(text || "").matchAll(GROUNDING_CLAIM_RE)) {
    const norm = m[0]
      .toLowerCase()
      .replace(/\s+/g, " ")
      .replace(/(\d)\s+(?=[a-z%])/gi, "$1")
      .trim();
    if (norm) out.add(norm);
  }
  return out;
}

export function verifyClaimGrounding(proposedContent, groundingSources = []) {
  const proposedClaims = extractLiteralClaimTokens(proposedContent);
  if (proposedClaims.size === 0) return { ok: true, ungroundedClaims: [] };
  const supported = new Set();
  for (const src of groundingSources) {
    for (const tok of extractLiteralClaimTokens(src)) supported.add(tok);
  }
  const ungroundedClaims = [...proposedClaims].filter((claim) => !supported.has(claim));
  return { ok: ungroundedClaims.length === 0, ungroundedClaims };
}

function addCitationUnique(list, cite) {
  if (!list.includes(cite) && list.length < 5) list.push(cite);
}

function recordRejectedApproach(rec, rejMap) {
  const clean = rec.content.trim();
  const key = clean.toLowerCase().replace(/\s+/g, " ");
  if (!key) return;
  const cite = rec.citation || "?";
  const prev = rejMap.get(key);
  if (prev) {
    prev.seenCount += 1;
    addCitationUnique(prev.citations, cite);
  } else {
    rejMap.set(key, { citation: cite, citations: [cite], content: clean, seenCount: 1 });
  }
}

function updateExistingConstraint(prev, cite, modelProb) {
  prev.seenCount += 1;
  addCitationUnique(prev.citations, cite);
  const countConf = Math.min(0.9, Number((0.3 + prev.seenCount * 0.2).toFixed(1)));
  prev.confidence = Math.max(prev.confidence, countConf, modelProb ?? 0);
}

function recordNegativeConstraint(rec, negMap) {
  const clean = rec.content.trim();
  const key = clean.toLowerCase().replace(/\s+/g, " ");
  if (!key) return;
  const cite = rec.citation || "?";
  const modelProb = typeof rec?.decision?.pNeg === "number" ? Number(rec.decision.pNeg.toFixed(2)) : null;
  const prev = negMap.get(key);
  if (prev) updateExistingConstraint(prev, cite, modelProb);
  else
    negMap.set(key, { citation: cite, citations: [cite], content: clean, seenCount: 1, confidence: modelProb ?? 0.5 });
}

function classifyConstraintRecord(rec, state) {
  if (rec?.role === "checkpoint") {
    state.checkpointCount += 1;
    return;
  }
  if (typeof rec?.content !== "string") return;
  if (rec.role === "rejected_approach") recordRejectedApproach(rec, state.rejMap);
  else if (rec.role === "negative_constraint") recordNegativeConstraint(rec, state.negMap);
}

function sortConstraintsDesc(a, b) {
  return b.seenCount - a.seenCount || b.confidence - a.confidence;
}

export function summarizeNegativeConstraints(records) {
  const state = { checkpointCount: 0, negMap: new Map(), rejMap: new Map() };
  for (const rec of records) classifyConstraintRecord(rec, state);
  return {
    checkpointCount: state.checkpointCount,
    negConstraints: [...state.negMap.values()].sort(sortConstraintsDesc).slice(0, 12),
    rejectedApproaches: [...state.rejMap.values()].sort((a, b) => b.seenCount - a.seenCount).slice(0, 8),
  };
}

function buildSolutionSummaryEntry(file, raw) {
  const fm = parseFrontmatter(raw);
  const body = raw
    .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "")
    .replace(/\s+/g, " ")
    .trim();
  return { relPath: file.relPath, title: fm?.title || path.basename(file.relPath, ".md"), summary: body.slice(0, 320) };
}

export function collectExistingSolutionSummaries(wsRoot, policy) {
  const files = collectTargetFiles(wsRoot, policy).filter((f) => isSolutionNotePath(f.relPath));
  const out = [];
  for (const f of files.slice(0, 16)) {
    const raw = readUtf8OrNull(f.absPath);
    if (raw !== null) out.push(buildSolutionSummaryEntry(f, raw));
  }
  return out;
}
