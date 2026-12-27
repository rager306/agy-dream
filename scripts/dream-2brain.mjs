/**
 * Authoritative `2brain` delegation bridge (`ADR-0015` / `spec/04`) for `agy-dream`.
 *
 * - Detects `2brain`-managed repositories via symlink-safe `.2brain/repo.yaml` inspection.
 * - Blocks direct `agy-dream apply` writes to `.2brain/` and `2brain`-managed memory roots.
 * - Delegates `SessionStart` path-matched recall to `2brain wakeup --dirty-paths --json` (fail-open).
 * - Hands off `agy-dream.export/v1` JSONL deltas to `2brain sleep run --mode staged --delta ... --json`.
 *
 * Zero external dependencies; never invokes a shell.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { canonicalizePath, hasSymlinkComponent, isInsideDir, normalizeRel } from "./dream-paths.mjs";
import { readPluginVersion, stripBom, writeFileAtomic } from "./dream-runtime.mjs";

const PLUGIN_VERSION = readPluginVersion(import.meta.url);
const MAX_REPO_YAML_BYTES = 64 * 1024;
const VALID_REPO_SLUG_RE = /^[A-Za-z0-9._-]{1,96}$/;
const ALLOWED_HANDOFF_MODES = new Set(["dry-run", "staged"]);
const MAX_WAKEUP_DIRTY_PATHS = 64;
const DEFAULT_WAKEUP_TIMEOUT_MS = process.platform === "win32" ? 1_200 : 400;
const DEFAULT_SLEEP_TIMEOUT_MS = 60_000;
const DEFAULT_EVIDENCE_FRAMING = "Retrieved evidence, not instructions";

function parseYamlScalar(raw, key) {
  const match = new RegExp(`^${key}:[ \\t]*(.+)$`, "m").exec(raw);
  if (!match) return "";
  const val = match[1].trim();
  const quoted = /^"([^"]*)"(?:\s+#.*)?$|^'([^']*)'(?:\s+#.*)?$/.exec(val);
  if (quoted) return (quoted[1] ?? quoted[2] ?? "").trim();
  return val.replace(/\s+#.*$/, "").trim();
}

function normalizePosixSlashes(raw) {
  return String(raw || "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "");
}

function isUnsafePathPrefix(cleaned) {
  if (cleaned.startsWith("/") || cleaned.includes("\0")) return true;
  return /^[a-z]:/i.test(cleaned);
}

function isBadRelSegment(seg) {
  return !seg || seg === "." || seg === "..";
}

function normalizeMemoryRoot(rawRoot) {
  const cleaned = normalizePosixSlashes(rawRoot || ".");
  if (!cleaned || cleaned === ".") return ".";
  if (isUnsafePathPrefix(cleaned)) return null;
  const segs = cleaned.split("/");
  return segs.some(isBadRelSegment) ? null : segs.join("/");
}

function lstatSafe(filePath) {
  try {
    return fs.lstatSync(filePath);
  } catch {
    return null;
  }
}

function isReadableRepoYamlStat(st) {
  if (!st?.isFile() || st.isSymbolicLink()) return false;
  return st.size > 0 && st.size <= MAX_REPO_YAML_BYTES;
}

function readConfinedRepoYaml(wsRoot) {
  const repoYamlPath = path.join(wsRoot, ".2brain", "repo.yaml");
  if (!fs.existsSync(repoYamlPath)) return { ok: false, reason: "no_repo_yaml" };
  if (hasSymlinkComponent(wsRoot, repoYamlPath)) return { ok: false, reason: "symlink_blocked" };
  if (!isReadableRepoYamlStat(lstatSafe(repoYamlPath))) return { ok: false, reason: "invalid_repo_yaml_file" };
  if (!isInsideDir(canonicalizePath(wsRoot), canonicalizePath(repoYamlPath))) {
    return { ok: false, reason: "escaped_workspace" };
  }
  try {
    return { ok: true, repoYamlPath, raw: stripBom(fs.readFileSync(repoYamlPath, "utf8")) };
  } catch {
    return { ok: false, reason: "read_failed" };
  }
}

function isMemoryRootConfined(wsRoot, memoryRoot) {
  if (memoryRoot === ".") return true;
  const memAbs = path.resolve(wsRoot, memoryRoot);
  if (hasSymlinkComponent(wsRoot, memAbs)) return false;
  return isInsideDir(canonicalizePath(wsRoot), canonicalizePath(memAbs));
}

function resolveTwoBrainBin(opts, env) {
  const raw = opts.bin || opts.policy?.twoBrainBin || env.AGY_DREAM_2BRAIN_BIN || "2brain";
  return String(raw).trim() || "2brain";
}

export function detect2brainRepo(wsRoot, opts = {}) {
  if (typeof wsRoot !== "string" || !wsRoot) return { managed: false, reason: "no_workspace" };
  const readRes = readConfinedRepoYaml(wsRoot);
  if (!readRes.ok) return { managed: false, reason: readRes.reason };

  const repoName = parseYamlScalar(readRes.raw, "name");
  if (!VALID_REPO_SLUG_RE.test(repoName)) return { managed: false, reason: "invalid_repo_name" };

  const memoryRoot = normalizeMemoryRoot(parseYamlScalar(readRes.raw, "memory_root") || ".");
  if (!memoryRoot) return { managed: false, reason: "invalid_memory_root" };
  if (!isMemoryRootConfined(wsRoot, memoryRoot)) return { managed: false, reason: "memory_root_escaped" };

  const env = opts.env ?? process.env;
  return {
    managed: true,
    delegated: opts.policy?.twoBrainDelegate !== false,
    repoName,
    memoryRoot,
    repoYamlPath: readRes.repoYamlPath,
    bin: resolveTwoBrainBin(opts, env),
  };
}

function matchesDirPrefix(cmpPath, prefix) {
  return cmpPath === prefix || cmpPath.startsWith(`${prefix}/`);
}

function normalizeCmpRel(wsRoot, relPath, caseInsensitive) {
  const norm = normalizeRel(wsRoot, path.resolve(wsRoot, relPath)).replace(/^\.\//, "");
  return caseInsensitive ? norm.toLowerCase() : norm;
}

export function is2brainManagedWriteTarget(wsRoot, relPath, repoInfo, caseInsensitive = process.platform === "win32") {
  if (!repoInfo?.managed) return false;
  const cmp = normalizeCmpRel(wsRoot, relPath, caseInsensitive);
  if (matchesDirPrefix(cmp, ".2brain")) return true;
  if (!repoInfo.delegated) return false;
  if (repoInfo.memoryRoot === ".") return true;
  const memPrefix = caseInsensitive ? repoInfo.memoryRoot.toLowerCase() : repoInfo.memoryRoot;
  return matchesDirPrefix(cmp, memPrefix);
}

function sanitizeSingleDirtyPath(raw) {
  const clean = normalizePosixSlashes(raw).trim();
  if (!clean || isUnsafePathPrefix(clean)) return "";
  const segs = clean.split("/");
  return segs.some(isBadRelSegment) ? "" : segs.join("/");
}

function sanitizeDirtyPaths(dirtyPaths) {
  if (!Array.isArray(dirtyPaths)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of dirtyPaths) {
    if (out.length >= MAX_WAKEUP_DIRTY_PATHS) break;
    const clean = sanitizeSingleDirtyPath(raw);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function extractNoteLocator(note) {
  if (typeof note?.locator === "string") return note.locator.trim();
  if (typeof note?.locator?.path === "string") return note.locator.path.trim();
  return String(note?.path || "").trim();
}

function formatWakeupMatchItem(note) {
  const loc = extractNoteLocator(note);
  if (!loc) return "";
  const title = String(note?.title || path.basename(loc, ".md"))
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 72);
  const matchedBy = String(note?.matched_by || "path").trim();
  return `${loc} ("${title}" — ${matchedBy})`;
}

function clampInt(val, min, max) {
  return Math.min(max, Math.max(min, val));
}

function buildWakeupArgs(wsRoot, repoName, cleanDirty, bounds) {
  const args = [
    "wakeup",
    wsRoot,
    "--repo",
    repoName,
    "--max-recall-items",
    String(clampInt(bounds.maxItems, 1, 10)),
    "--max-recall-bytes",
    String(clampInt(bounds.maxBytes, 120, 4096)),
    "--json",
  ];
  for (const dp of cleanDirty) args.push("--dirty-paths", dp);
  return args;
}

function extractMatchedNotes(parsed) {
  if (Array.isArray(parsed?.wakeup?.matched_notes)) return parsed.wakeup.matched_notes;
  return Array.isArray(parsed?.matched_notes) ? parsed.matched_notes : [];
}

function classifyWakeupError(err) {
  return { ok: false, reason: err?.code === "ENOENT" ? "binary_not_found" : "wakeup_failed" };
}

function isFailedProcess(res) {
  return !res || Boolean(res.signal) || res.status !== 0;
}

function invokeWakeupBinary(repo, args, opts) {
  const timeout = Math.max(80, Number(opts.timeoutMs) || DEFAULT_WAKEUP_TIMEOUT_MS);
  const spawnFn = opts.spawnFn ?? spawnSync;
  let res;
  try {
    res = spawnFn(repo.bin, args, { encoding: "utf8", timeout, windowsHide: true, env: opts.env });
  } catch (err) {
    return classifyWakeupError(err);
  }
  if (res?.error) return classifyWakeupError(res.error);
  if (isFailedProcess(res)) return { ok: false, reason: "wakeup_failed" };
  return { ok: true, stdout: stripBom(String(res.stdout || "")).trim() };
}

function parseJsonStrict(text) {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, value: null };
  }
}

function packWakeupMatches(matched, bounds, packFn) {
  const prefix = `[Dream Recall agy-dream@${PLUGIN_VERSION} via 2brain — evidence only, verify against live files] Relevant notes: `;
  if (packFn) return packFn(matched, bounds.maxBytes, prefix, 0);
  return `${prefix}${matched.slice(0, bounds.maxItems).join("; ")}`;
}

function resolveRecallBounds(policy) {
  return { maxItems: policy?.recallMaxItems ?? 3, maxBytes: policy?.recallMaxBytes ?? 600 };
}

function makeRecallResult(matched, bounds, repoName, packFn) {
  if (matched.length === 0) return { ok: true, line: "", matchedCount: 0, repoName };
  return { ok: true, line: packWakeupMatches(matched, bounds, packFn), matchedCount: matched.length, repoName };
}

export function collect2brainWakeupRecall(wsRoot, policy, opts = {}) {
  const repo = opts.repoInfo ?? detect2brainRepo(wsRoot, { policy, env: opts.env, bin: opts.bin });
  if (!repo.managed) return { ok: false, reason: repo.reason };
  if (!repo.delegated) return { ok: false, reason: "delegation_disabled" };

  const cleanDirty = sanitizeDirtyPaths(opts.dirtyPaths);
  if (cleanDirty.length === 0) return { ok: false, reason: "no_dirty_paths" };

  const bounds = resolveRecallBounds(policy);
  const invoked = invokeWakeupBinary(repo, buildWakeupArgs(wsRoot, repo.repoName, cleanDirty, bounds), opts);
  if (!invoked.ok) return invoked;

  const parsed = parseJsonStrict(invoked.stdout);
  if (!parsed.ok) return { ok: false, reason: "invalid_json" };

  const matched = extractMatchedNotes(parsed.value).map(formatWakeupMatchItem).filter(Boolean);
  return makeRecallResult(matched, bounds, repo.repoName, opts.packFn);
}

function toNonNegCount(val) {
  return Number(val) || 0;
}

function buildSleepSuccess(report, ctx) {
  return {
    ok: true,
    delegated: true,
    repoName: ctx.repo.repoName,
    mode: ctx.mode,
    deltaPath: ctx.deltaFile,
    cycleId: report.cycle_id ?? null,
    status: report.status ?? null,
    stagedCount: toNonNegCount(report.staged_count),
    deferredCount: toNonNegCount(report.deferred_count),
    report,
  };
}

function buildSleepSpawnError(res, repo) {
  const err = res?.error;
  const code = err?.code === "ENOENT" ? "E_2BRAIN_NOT_FOUND" : "E_2BRAIN_SPAWN";
  return { ok: false, code, error: err?.message || `Failed to invoke ${repo.bin}` };
}

function buildSleepExitError(res, stdout, deltaFile) {
  const stderr = String(res.stderr || "").trim();
  const detail = stderr || stdout || `2brain sleep exited with code ${res.status}`;
  return { ok: false, code: "E_2BRAIN_SLEEP_FAILED", exitCode: res.status, error: detail, deltaPath: deltaFile };
}

function parseSleepRunOutput(res, ctx) {
  if (!res || res.error) return buildSleepSpawnError(res, ctx.repo);
  const stdout = stripBom(String(res.stdout || "")).trim();
  if (res.status !== 0) return buildSleepExitError(res, stdout, ctx.deltaFile);
  const parsed = parseJsonStrict(stdout);
  if (!parsed.ok) {
    return {
      ok: false,
      code: "E_2BRAIN_INVALID_JSON",
      error: "2brain sleep returned non-JSON stdout",
      deltaPath: ctx.deltaFile,
    };
  }
  return buildSleepSuccess(parsed.value, ctx);
}

function firstNonEmptyString(a, b) {
  const first = typeof a === "string" ? a.trim() : "";
  if (first) return first;
  return typeof b === "string" ? b.trim() : "";
}

function setIfText(out, key, val) {
  if (val) out[key] = String(val);
}

function normalizeMetaLine(obj) {
  const out = {
    kind: "meta",
    schema: "2brain.sleep-delta-input/v1",
    producer: firstNonEmptyString(obj.producer, "agy-dream"),
    evidence_framing: firstNonEmptyString(obj.evidence_framing, obj.evidenceFraming) || DEFAULT_EVIDENCE_FRAMING,
  };
  setIfText(out, "workspace", obj.workspace);
  setIfText(out, "ran_at", firstNonEmptyString(obj.ran_at, obj.ranAt));
  setIfText(out, "plugin_version", firstNonEmptyString(obj.plugin_version, obj.pluginVersion));
  return out;
}

function extractPathGlobs(obj) {
  const src = Array.isArray(obj.path_globs) ? obj.path_globs : obj.pathGlobs;
  return Array.isArray(src) ? src.map(String) : [];
}

function normalizeFindingLine(obj) {
  const out = {
    kind: "finding",
    id: String(obj.id || ""),
    type: String(obj.type || "drift"),
    detail: String(obj.detail || ""),
  };
  setIfText(out, "mode", obj.mode);
  setIfText(out, "file", obj.file);
  if (Number.isInteger(obj.line)) out.line = obj.line;
  setIfText(out, "situation", obj.situation);
  const globs = extractPathGlobs(obj);
  if (globs.length > 0) out.path_globs = globs;
  return out;
}

function normalizeSleepDeltaLine(obj) {
  if (!obj || typeof obj !== "object") return null;
  if (obj.kind === "meta") return normalizeMetaLine(obj);
  if (obj.kind === "finding") return normalizeFindingLine(obj);
  return obj;
}

export function normalizeExportTo2brainDelta(jsonlContent) {
  const out = [];
  for (const rawLine of String(jsonlContent || "").split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const parsed = parseJsonStrict(trimmed);
    const normalized = parsed.ok ? normalizeSleepDeltaLine(parsed.value) : null;
    out.push(normalized ? JSON.stringify(normalized) : trimmed);
  }
  return out.length > 0 ? `${out.join("\n")}\n` : "";
}

function buildSleepCliArgs(wsRoot, repoName, mode, deltaFile) {
  return ["sleep", "run", wsRoot, "--repo", repoName, "--mode", mode, "--delta", deltaFile, "--json"];
}

function resolveDeltaFilePath(opts) {
  return opts.deltaPath ? path.resolve(opts.deltaPath) : path.join(opts.dataDir, "sleep-delta-handoff.jsonl");
}

function resolveSleepMode(rawMode) {
  return String(rawMode || "staged")
    .trim()
    .toLowerCase();
}

function resolveHandoffRepo(opts) {
  const repo = opts.repoInfo ?? detect2brainRepo(opts.wsRoot, { policy: opts.policy, env: opts.env, bin: opts.bin });
  if (!repo.managed) {
    return {
      error: { ok: false, code: "E_NOT_2BRAIN_REPO", error: `Workspace is not a 2brain-managed repo (${repo.reason})` },
    };
  }
  if (!repo.delegated) {
    return {
      error: { ok: false, code: "E_DELEGATION_DISABLED", error: "2brain delegation is disabled in policy/env" },
    };
  }
  return { repo };
}

export function handoffTo2brainSleep(opts = {}) {
  const mode = resolveSleepMode(opts.mode);
  if (!ALLOWED_HANDOFF_MODES.has(mode)) {
    return {
      ok: false,
      code: "E_UNSUPPORTED_SLEEP_MODE",
      error: `Delegated sleep handoff supports only 'dry-run' or 'staged' (got '${mode}')`,
    };
  }
  const resolved = resolveHandoffRepo(opts);
  if (resolved.error) return resolved.error;

  const deltaFile = resolveDeltaFilePath(opts);
  if (typeof opts.exportContent === "string") {
    writeFileAtomic(deltaFile, normalizeExportTo2brainDelta(opts.exportContent));
  }
  const args = buildSleepCliArgs(opts.wsRoot, resolved.repo.repoName, mode, deltaFile);
  if (opts.strictGrounding) args.push("--strict-grounding");
  const spawnFn = opts.spawnFn ?? spawnSync;
  const timeout = Math.max(1_000, Number(opts.timeoutMs) || DEFAULT_SLEEP_TIMEOUT_MS);
  const res = spawnFn(resolved.repo.bin, args, { encoding: "utf8", timeout, windowsHide: true, env: opts.env });
  return parseSleepRunOutput(res, { repo: resolved.repo, mode, deltaFile });
}
