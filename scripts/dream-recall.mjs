/**
 * Zero-MCP path-matched `SessionStart` recall and opt-in `gemini-decision-2`
 * semantic recall re-ranking for `agy-dream`.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { collect2brainWakeupRecall } from "./dream-2brain.mjs";
import { rerankSessionRecallCandidates } from "./dream-decision.mjs";
import { isLikelyBinaryFile, isWslUncPath, readPluginVersion, resolveCeDocsRoot, stripBom } from "./dream-lib.mjs";

const PLUGIN_VERSION = readPluginVersion(import.meta.url);
const RECALL_SCAN_BUDGET_MS = process.platform === "win32" ? 900 : 180;
const RECALL_MAX_FILES = 40;
const TRIVIAL_DIRTY_FILE_RE =
  /(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|cargo\.lock|poetry\.lock|uv\.lock|composer\.lock|gemfile\.lock|bun\.lockb?|\.ds_store|thumbs\.db)$/i;
const TRIVIAL_DIRTY_EXT_RE =
  /\.(?:min\.js|min\.css|map|png|jpe?g|webp|gif|ico|svg|bmp|woff2?|ttf|eot|pdf|zip|tar|gz|tgz|br|zst|mp4|mp3|wav)$/i;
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

function readDirSortedSafe(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

function isRecallableMarkdownFile(name) {
  if (!name.toLowerCase().endsWith(".md")) return false;
  const upper = name.toUpperCase();
  return upper !== "README.MD" && upper !== "MEMORY.MD";
}

function handleSolutionDirEntry(ent, dir, out) {
  if (ent.isSymbolicLink()) return;
  const full = path.join(dir, ent.name);
  if (ent.isDirectory()) {
    listSolutionFiles(full, out);
    return;
  }
  if (ent.isFile() && isRecallableMarkdownFile(ent.name)) out.push(full);
}

function listSolutionFiles(dir, out = []) {
  if (out.length >= RECALL_MAX_FILES || !fs.existsSync(dir)) return out;
  for (const ent of readDirSortedSafe(dir)) {
    if (out.length >= RECALL_MAX_FILES) break;
    handleSolutionDirEntry(ent, dir, out);
  }
  return out;
}

function unquoteScalar(val) {
  return val.replace(/^["']|["']$/g, "").trim();
}

function parseListScalarInto(targetList, val) {
  if (val.startsWith("[") && val.endsWith("]")) {
    for (const part of val.slice(1, -1).split(",")) {
      const clean = unquoteScalar(part.trim());
      if (clean) targetList.push(clean);
    }
    return;
  }
  const clean = unquoteScalar(val);
  if (clean) targetList.push(clean);
}

function mapFrontmatterListKey(key) {
  if (key === "pathGlobs" || key === "paths") return "pathGlobs";
  return key === "tags" ? "tags" : "";
}

function assignFrontmatterKey(key, val, state) {
  const listKey = mapFrontmatterListKey(key);
  if (listKey) {
    if (!val) state.activeListKey = listKey;
    else parseListScalarInto(state.meta[listKey], val);
    return;
  }
  if (key === "title" || key === "module") state.meta[key] = unquoteScalar(val);
}

function processFrontmatterLine(trimmed, state) {
  if (/^-\s+/.test(trimmed) && state.activeListKey) {
    const item = unquoteScalar(trimmed.replace(/^-\s+/, "").trim());
    if (item) state.meta[state.activeListKey].push(item);
    return;
  }
  state.activeListKey = "";
  const idx = trimmed.indexOf(":");
  if (idx <= 0) return;
  assignFrontmatterKey(trimmed.slice(0, idx).trim(), trimmed.slice(idx + 1).trim(), state);
}

function parseSolutionMeta(raw) {
  const lines = raw.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return null;
  const state = { activeListKey: "", meta: { title: "", module: "", pathGlobs: [], tags: [] } };
  const limit = Math.min(lines.length, 60);
  for (let i = 1; i < limit; i += 1) {
    const trimmed = lines[i].trim();
    if (trimmed === "---") return state.meta;
    processFrontmatterLine(trimmed, state);
  }
  return null;
}

function globCharToRegex(collapsed, i) {
  if (collapsed.startsWith("**/", i)) return { frag: "(?:.*/)?", step: 3 };
  if (collapsed.startsWith("**", i)) return { frag: ".*", step: 2 };
  if (collapsed[i] === "*") return { frag: "[^/]*", step: 1 };
  if (collapsed[i] === "?") return { frag: "[^/]", step: 1 };
  return { frag: collapsed[i].replace(/[.+^${}()|[\]\\]/g, "\\$&"), step: 1 };
}

function compileGlobRegex(cleanPat) {
  const collapsed = cleanPat.replace(/\*{2,}/g, "**");
  let reSrc = "";
  for (let i = 0; i < collapsed.length; ) {
    const { frag, step } = globCharToRegex(collapsed, i);
    reSrc += frag;
    i += step;
  }
  return new RegExp(`^${reSrc}$`, "i");
}

export function globMatchesPath(pattern, relPath) {
  const cleanPat = String(pattern || "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .trim();
  if (!cleanPat) return false;
  const normPath = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (normPath === cleanPat || normPath.startsWith(`${cleanPat.replace(/\/+$/, "")}/`)) return true;
  try {
    return compileGlobRegex(cleanPat).test(normPath);
  } catch {
    return false;
  }
}

function parsePorcelainLine(ln) {
  let p = ln.slice(3).trim();
  const arrowIdx = p.indexOf(" -> ");
  if (arrowIdx >= 0) p = p.slice(arrowIdx + 4).trim();
  return p.replace(/^"(.*)"$/, "$1");
}

function isWslOnWindows(p) {
  return process.platform === "win32" && isWslUncPath(p);
}

function isGitStatusFailed(res) {
  if (res.status !== 0) return true;
  return Boolean(res.error || res.signal);
}

function getDirtyPaths(wsRoot, timeoutMs) {
  if (!wsRoot || isWslOnWindows(wsRoot)) return [];
  try {
    const res = spawnSync("git", ["-C", wsRoot, "status", "--porcelain"], {
      encoding: "utf8",
      timeout: Math.max(40, timeoutMs),
      windowsHide: true,
    });
    if (isGitStatusFailed(res)) return [];
    return String(res.stdout || "")
      .split(/\r?\n/)
      .map(parsePorcelainLine)
      .filter(Boolean);
  } catch {
    return [];
  }
}

function hasAnyMetaHint(fm) {
  if (!fm) return false;
  return fm.pathGlobs.length > 0 || Boolean(fm.module) || fm.tags.length > 0;
}

function extractAdrSlugTokens(filePath) {
  return path
    .basename(filePath, ".md")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 4 && !/^(?:adr|\d+)$/.test(t) && !ADR_STOP_TOKENS.has(t));
}

function parseNoteMeta(raw, filePath, isAdr = false) {
  const fm = parseSolutionMeta(raw);
  if (fm?.title) return fm;
  if (!isAdr) return null;
  const heading = /^#\s+(.+)$/m.exec(raw)?.[1]?.trim() || path.basename(filePath, ".md");
  if (hasAnyMetaHint(fm)) return { ...fm, title: heading };
  return { title: heading, module: "", pathGlobs: [], tags: extractAdrSlugTokens(filePath) };
}

function isTrivialDirtyPath(relPath) {
  const norm = String(relPath || "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .trim();
  if (!norm) return true;
  return TRIVIAL_DIRTY_FILE_RE.test(norm) || TRIVIAL_DIRTY_EXT_RE.test(norm);
}

function hasCandidatesAndDirtyPaths(allNotes, dirtyPaths) {
  if (!Array.isArray(allNotes) || allNotes.length === 0) return false;
  return Array.isArray(dirtyPaths) && dirtyPaths.length > 0;
}

export function shouldInvokeRecallRerank({
  dirtyPaths = [],
  matched = [],
  matchedTotal = matched.length,
  exactGlobMatches = 0,
  allNotes = [],
  maxItems = 3,
} = {}) {
  if (!hasCandidatesAndDirtyPaths(allNotes, dirtyPaths)) return { invoke: false, reason: "no_candidates" };
  if (dirtyPaths.every(isTrivialDirtyPath)) return { invoke: false, reason: "trivial_dirty_paths" };
  if (exactGlobMatches >= maxItems) return { invoke: false, reason: "exact_glob_quota_met" };
  if (matchedTotal <= maxItems && matchedTotal >= allNotes.length) {
    return { invoke: false, reason: "all_notes_already_matched" };
  }
  return { invoke: true, reason: "ambiguous_candidates" };
}

function computeOverflowFooterBytes(remainingCount) {
  return remainingCount > 0 ? Buffer.byteLength(` (+${remainingCount} more)`, "utf8") : 0;
}

function appendRecallOverflowFooter(out, totalOmitted, maxBytes) {
  if (totalOmitted <= 0) return out;
  const footer = ` (+${totalOmitted} more)`;
  return Buffer.byteLength(`${out}${footer}`, "utf8") <= maxBytes ? `${out}${footer}` : out;
}

export function packRecallEntries(items, maxBytes, prefix, extraOverflow = 0) {
  if (!Array.isArray(items) || items.length === 0) return "";
  const extra = Math.max(0, Math.floor(Number(extraOverflow) || 0));
  const prefixBytes = Buffer.byteLength(prefix, "utf8");
  if (prefixBytes >= maxBytes) return "";

  const chosen = [];
  let usedBytes = prefixBytes;
  let skippedByBudget = 0;

  for (let i = 0; i < items.length; i += 1) {
    const sep = chosen.length === 0 ? "" : "; ";
    const addBytes = Buffer.byteLength(`${sep}${items[i]}`, "utf8");
    const reserve = computeOverflowFooterBytes(items.length - 1 - i + skippedByBudget + extra);
    if (usedBytes + addBytes + reserve <= maxBytes) {
      chosen.push(items[i]);
      usedBytes += addBytes;
    } else {
      skippedByBudget += 1;
    }
  }

  if (chosen.length === 0) return "";
  return appendRecallOverflowFooter(`${prefix}${chosen.join("; ")}`, skippedByBudget + extra, maxBytes);
}

function formatRecallOutput(matches, maxBytes, extraOverflow = 0) {
  if (matches.length === 0) return "";
  const prefix = `[Dream Recall agy-dream@${PLUGIN_VERSION} — evidence only, verify against live files] Relevant notes: `;
  return packRecallEntries(matches, maxBytes, prefix, extraOverflow);
}

function appendUniqueDir(dirs, candidate) {
  if (path.resolve(candidate) !== path.resolve(dirs[0])) dirs.push(candidate);
}

function discoverRecallDirs(wsRoot) {
  const solutionDirs = [path.join(wsRoot, "docs", "solutions")];
  const adrDirs = [path.join(wsRoot, "docs", "adr")];
  const ceDocsRoot = resolveCeDocsRoot(wsRoot);
  if (ceDocsRoot) {
    appendUniqueDir(solutionDirs, path.join(wsRoot, ceDocsRoot, "solutions"));
    appendUniqueDir(adrDirs, path.join(wsRoot, ceDocsRoot, "adr"));
  }
  return {
    existingSolutionDirs: solutionDirs.filter((d) => fs.existsSync(d)),
    existingAdrDirs: adrDirs.filter((d) => fs.existsSync(d)),
  };
}

function appendDirCandidates(dirs, isAdr, seenFiles, candidates) {
  for (const dir of dirs) {
    for (const file of listSolutionFiles(dir)) {
      const resolved = path.resolve(file);
      if (seenFiles.has(resolved)) continue;
      seenFiles.add(resolved);
      candidates.push({ file, isAdr });
    }
  }
}

function buildSelfSkipPrefixes(wsRoot, dirs) {
  return dirs.map((d) => `${path.relative(wsRoot, d).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()}/`);
}

function isSelfDocDirtyPath(normDp, relSol, selfSkipPrefixes) {
  if (normDp === relSol) return true;
  const lower = normDp.toLowerCase();
  return selfSkipPrefixes.some((pfx) => lower.startsWith(pfx));
}

function matchSingleDirtyPath(meta, dp, relSol, selfSkipPrefixes) {
  const normDp = dp.replace(/\\/g, "/").replace(/^\.\//, "");
  if (isSelfDocDirtyPath(normDp, relSol, selfSkipPrefixes)) return null;
  if (meta.pathGlobs.some((g) => globMatchesPath(g, normDp))) return { matchedBy: dp, matchedViaGlob: true };
  const segs = normDp.toLowerCase().split(/[\\/._-]+/);
  if (meta.module && segs.includes(meta.module.toLowerCase())) return { matchedBy: dp, matchedViaGlob: false };
  if (meta.tags.some((t) => t.length >= 3 && segs.includes(t.toLowerCase()))) {
    return { matchedBy: dp, matchedViaGlob: false };
  }
  return null;
}

function findMatchingDirtyPath(meta, dirtyPaths, relSol, selfSkipPrefixes) {
  for (const dp of dirtyPaths) {
    const hit = matchSingleDirtyPath(meta, dp, relSol, selfSkipPrefixes);
    if (hit) return hit;
  }
  return null;
}

function buildNoteSummary(raw, relSol, meta) {
  const body = raw
    .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "")
    .replace(/\s+/g, " ")
    .trim();
  return { relPath: relSol, title: meta.title, tags: meta.tags, summary: body.slice(0, 180) };
}

function readCandidateNote(absFile, isAdr) {
  if (isLikelyBinaryFile(absFile)) return null;
  try {
    const raw = stripBom(fs.readFileSync(absFile, "utf8"));
    const meta = parseNoteMeta(raw, absFile, isAdr);
    return meta?.title ? { raw, meta } : null;
  } catch {
    return null;
  }
}

function recordEvaluatedCandidate(note, relSol, hit, state) {
  if (!hit) {
    if (state.otherNotes.length < 12) state.otherNotes.push(buildNoteSummary(note.raw, relSol, note.meta));
    return;
  }
  state.matchedTotal += 1;
  if (hit.matchedViaGlob) state.exactGlobMatches += 1;
  if (state.matched.length < state.maxItems) {
    state.matched.push(`${relSol} ("${note.meta.title.slice(0, 72)}" — matches ${hit.matchedBy})`);
  }
  if (state.matchedNotes.length < 12) state.matchedNotes.push(buildNoteSummary(note.raw, relSol, note.meta));
}

function filterNonSelfDirtyPaths(dirtyPaths, selfSkipPrefixes) {
  return dirtyPaths.filter((dp) => {
    const lower = dp.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
    return !selfSkipPrefixes.some((pfx) => lower.startsWith(pfx));
  });
}

function scanCandidateNotes(candidates, ctx) {
  const state = {
    maxItems: ctx.maxItems,
    matched: [],
    matchedTotal: 0,
    exactGlobMatches: 0,
    matchedNotes: [],
    otherNotes: [],
  };
  for (const { file: absFile, isAdr } of candidates) {
    if (Date.now() > ctx.deadline) break;
    const note = readCandidateNote(absFile, isAdr);
    if (!note) continue;
    const relSol = path.relative(ctx.wsRoot, absFile).replace(/\\/g, "/");
    const hit = findMatchingDirtyPath(note.meta, ctx.dirtyPaths, relSol, ctx.selfSkipPrefixes);
    recordEvaluatedCandidate(note, relSol, hit, state);
  }
  return state;
}

function collectRecallCandidates(wsRoot, policy, opts = {}) {
  const empty = { dirtyPaths: [], matched: [], matchedTotal: 0, exactGlobMatches: 0, allNotes: [] };
  if (!policy?.recallOnSessionStart) return empty;
  const { existingSolutionDirs, existingAdrDirs } = discoverRecallDirs(wsRoot);
  if (existingSolutionDirs.length === 0 && existingAdrDirs.length === 0) return empty;

  const deadline = Date.now() + (opts.budgetMs ?? RECALL_SCAN_BUDGET_MS);
  const dirtyPaths = Array.isArray(opts.dirtyPaths) ? opts.dirtyPaths : getDirtyPaths(wsRoot, deadline - Date.now());
  if (dirtyPaths.length === 0) return empty;

  const candidates = [];
  const seenFiles = new Set();
  appendDirCandidates(existingSolutionDirs, false, seenFiles, candidates);
  appendDirCandidates(existingAdrDirs, true, seenFiles, candidates);
  if (candidates.length === 0) return { ...empty, dirtyPaths };

  const selfSkipPrefixes = buildSelfSkipPrefixes(wsRoot, [...existingSolutionDirs, ...existingAdrDirs]);
  const state = scanCandidateNotes(candidates, {
    wsRoot,
    dirtyPaths,
    selfSkipPrefixes,
    deadline,
    maxItems: policy.recallMaxItems ?? 3,
  });

  return {
    dirtyPaths: filterNonSelfDirtyPaths(dirtyPaths, selfSkipPrefixes),
    matched: state.matched,
    matchedTotal: state.matchedTotal,
    exactGlobMatches: state.exactGlobMatches,
    allNotes: [...state.matchedNotes, ...state.otherNotes].slice(0, 12),
  };
}

function try2brainSessionRecall(wsRoot, policy, opts) {
  if (!policy?.recallOnSessionStart || policy?.twoBrainDelegate === false) return "";
  const dirtyPaths = Array.isArray(opts.dirtyPaths)
    ? opts.dirtyPaths
    : getDirtyPaths(wsRoot, opts.budgetMs ?? RECALL_SCAN_BUDGET_MS);
  if (dirtyPaths.length === 0) return "";
  const delegated = collect2brainWakeupRecall(wsRoot, policy, {
    dirtyPaths,
    env: opts.env,
    bin: opts.twoBrainBin,
    spawnFn: opts.twoBrainSpawnFn,
    timeoutMs: opts.twoBrainTimeoutMs,
    packFn: packRecallEntries,
  });
  return delegated.ok && delegated.line ? delegated.line : "";
}

export function collectSessionRecall(wsRoot, policy, opts = {}) {
  const delegatedLine = try2brainSessionRecall(wsRoot, policy, opts);
  if (delegatedLine) return delegatedLine;
  const { matched, matchedTotal } = collectRecallCandidates(wsRoot, policy, opts);
  return formatRecallOutput(matched, policy?.recallMaxBytes ?? 600, Math.max(0, matchedTotal - matched.length));
}

function buildSemanticRecallOutput(ranked, maxItems, maxBytes) {
  const shown = ranked.slice(0, maxItems);
  const lines = shown.map((n) => `${n.relPath} ("${n.title.slice(0, 72)}" — semantic p=${n.pRelevant.toFixed(2)})`);
  return formatRecallOutput(lines, maxBytes, Math.max(0, ranked.length - shown.length));
}

function buildRerankOptions(policy, opts, scanElapsedMs) {
  return {
    env: opts.env ?? process.env,
    homeDir: opts.homeDir,
    apiKeyEnv: policy.decisionApiKeyEnv,
    apiKeyEnvFile: policy.decisionApiKeyEnvFile,
    model: policy.decisionModel,
    timeoutMs: Math.min(policy.decisionRecallTimeoutMs ?? 1_500, Math.max(300, 3_000 - scanElapsedMs)),
    fetchFn: opts.fetchFn,
  };
}

function hasValidRankedResults(rerank) {
  if (!rerank.ok || !Array.isArray(rerank.ranked)) return false;
  return rerank.ranked.length > 0;
}

export async function collectSessionRecallAsync(wsRoot, policy, opts = {}) {
  const delegatedLine = try2brainSessionRecall(wsRoot, policy, opts);
  if (delegatedLine) return delegatedLine;
  const scanStartedAt = Date.now();
  const scan = collectRecallCandidates(wsRoot, policy, opts);
  const maxBytes = policy?.recallMaxBytes ?? 600;
  const maxItems = policy?.recallMaxItems ?? 3;
  const deterministicOverflow = Math.max(0, scan.matchedTotal - scan.matched.length);
  const fallback = () => formatRecallOutput(scan.matched, maxBytes, deterministicOverflow);

  if (!policy?.decisionRecallRerank) return fallback();
  if (!shouldInvokeRecallRerank({ ...scan, maxItems }).invoke) return fallback();

  const rerank = await rerankSessionRecallCandidates(
    scan.allNotes,
    scan.dirtyPaths,
    buildRerankOptions(policy, opts, Date.now() - scanStartedAt),
  );
  if (!hasValidRankedResults(rerank)) return fallback();
  return buildSemanticRecallOutput(rerank.ranked, maxItems, maxBytes);
}
