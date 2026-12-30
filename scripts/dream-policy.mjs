/**
 * Declarative policy loader, shared Decision API config (`decision.json`),
 * safe env-file key parser, and secret/high-entropy redaction for `agy-dream`.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readJsonFileSafe, stripBom } from "./dream-runtime.mjs";

export const DEFAULT_POLICY = Object.freeze({
  auto: true,
  minHours: 24,
  minSessions: 5,
  minStops: 30,
  minCheckpoints: 2,
  scanThrottleMs: 10 * 60 * 1000,
  lockStaleMs: 60 * 60 * 1000,
  maxSessionsRetained: 50,
  maxBackupsRetained: 20,
  maxRunsRetained: 200,
  maxDeltaLines: 240,
  maxLineChars: 600,
  toolErrorMaxChars: 360,
  checkpointMaxChars: 600,
  extractCheckpoints: true,
  extractNegativeConstraints: true,
  decisionTriage: false,
  decisionModel: "gemini-decision-2",
  decisionApiKeyEnv: "GEMINI_API_KEY",
  decisionLearnThreshold: 0.6,
  decisionNegThreshold: 0.5,
  decisionMaxItems: 40,
  decisionTimeoutMs: 8_000,
  decisionContradictionCheck: true,
  decisionRecallRerank: false,
  decisionRecallTimeoutMs: 1_500,
  recallOnSessionStart: true,
  recallMaxItems: 3,
  recallMaxBytes: 600,
  jaccardThreshold: 0.75,
  auditPolicyDuplicates: true,
  maxIndexLines: 200,
  maxIndexBytes: 25 * 1024,
  maxShrinkRatio: 0.5,
  twoBrainDelegate: true,
  twoBrainBin: "2brain",
  targets: Object.freeze([
    Object.freeze({ path: "MEMORY.md", kind: "file", mode: "mutable" }),
    Object.freeze({ path: ".agents/memory", kind: "dir", mode: "mutable" }),
    Object.freeze({ path: "docs/solutions", kind: "dir", mode: "mutable" }),
    Object.freeze({ path: "AGENTS.md", kind: "file", mode: "audit-only" }),
    Object.freeze({ path: "CODING_STANDARDS.md", kind: "file", mode: "audit-only" }),
    Object.freeze({ path: "REVIEW.md", kind: "file", mode: "audit-only" }),
    Object.freeze({ path: "CLAUDE.md", kind: "file", mode: "audit-only" }),
  ]),
});

const PROTECTED_AUDIT_ONLY = DEFAULT_POLICY.targets.filter((t) => t.mode === "audit-only");
const VALID_ENV_NAME_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const MAX_ENV_FILE_BYTES = 64 * 1024;
const BOOL_FALSE = new Set(["0", "false", "no", "off"]);
const BOOL_TRUE = new Set(["1", "true", "yes", "on"]);
const HEX_ONLY_RE = /^[0-9a-f]{24,64}$/i;
const PATH_LIKE_RE = /[\\/]/;

const KNOWN_SECRET_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
  /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/-]{16,}=*/g,
  /\b(?:gh[pousr]_|github_pat_|sk-(?:proj-|ant-)?|sk_(?:live|test)_|pk_(?:live|test)_|rk_(?:live|test)_|AIza|AKIA|ASIA|xox[baprs]-|tvly-|jina_|keen_)[A-Za-z0-9_-]{12,}\b/g,
  /\b(typesafe_api_key|openai_api_key|anthropic_api_key|gemini_api_key|google_api_key|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|passwd|secret[_-]?key)\s*([:=])\s*["']?([^\s"',;]{8,})["']?/gi,
  /(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi,
];

function isPlainObject(val) {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function parseBoolEnv(raw, fallback) {
  if (raw == null) return fallback;
  const v = String(raw).trim().toLowerCase();
  if (!v) return fallback;
  if (BOOL_FALSE.has(v)) return false;
  return BOOL_TRUE.has(v) ? true : fallback;
}

function parsePosNum(raw, fallback, bounds = {}) {
  if (raw == null || String(raw).trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  const min = bounds.min ?? 0;
  const max = bounds.max ?? Number.POSITIVE_INFINITY;
  return n >= min && n <= max ? n : fallback;
}

function parsePosInt(raw, fallback, bounds = {}) {
  return Math.floor(parsePosNum(raw, fallback, bounds));
}

function pickBool(primary, secondary, fallback) {
  if (typeof primary === "boolean") return primary;
  return typeof secondary === "boolean" ? secondary : fallback;
}

function ensureProtectedAuditOnly(targets) {
  const result = targets.map((t) => ({ ...t }));
  const present = new Set(result.filter((t) => t.mode === "audit-only").map((t) => t.path.toLowerCase()));
  for (const prot of PROTECTED_AUDIT_ONLY) {
    if (!present.has(prot.path.toLowerCase())) result.push({ ...prot });
  }
  return result;
}

function normalizeTargetEntry(item) {
  if (!isPlainObject(item) || typeof item.path !== "string") return null;
  const trimmed = item.path.trim();
  if (!trimmed) return null;
  return {
    path: trimmed,
    kind: item.kind === "file" ? "file" : "dir",
    mode: item.mode === "audit-only" ? "audit-only" : "mutable",
  };
}

function sanitizeTargets(rawTargets, fallbackTargets) {
  if (!Array.isArray(rawTargets) || rawTargets.length === 0) return fallbackTargets.map((t) => ({ ...t }));
  const clean = rawTargets.map(normalizeTargetEntry).filter(Boolean);
  return clean.length > 0 ? ensureProtectedAuditOnly(clean) : fallbackTargets.map((t) => ({ ...t }));
}

function isInvalidHomeToken(trimmed) {
  if (!trimmed || trimmed === "~") return true;
  return trimmed.includes("\0");
}

function resolveHomeFilePath(rawPath, homeDir) {
  if (typeof rawPath !== "string") return null;
  const trimmed = rawPath.trim();
  if (isInvalidHomeToken(trimmed)) return null;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return homeDir ? path.resolve(homeDir, trimmed.slice(2)) : null;
  }
  return path.isAbsolute(trimmed) ? path.resolve(trimmed) : null;
}

function parseSingleQuotedEnvValue(trimmed) {
  const end = trimmed.indexOf("'", 1);
  return (end >= 1 ? trimmed.slice(1, end) : trimmed.slice(1)).trim();
}

function parseDoubleQuotedEnvValue(trimmed) {
  let out = "";
  let i = 1;
  while (i < trimmed.length) {
    const ch = trimmed[i];
    if (ch === "\\" && i + 1 < trimmed.length) {
      out += trimmed[i + 1];
      i += 2;
      continue;
    }
    if (ch === '"') break;
    out += ch;
    i += 1;
  }
  return out.trim();
}

function parseEnvFileValue(rawVal) {
  const trimmed = rawVal.trim();
  if (!trimmed || trimmed.startsWith("#")) return "";
  if (trimmed.startsWith("'")) return parseSingleQuotedEnvValue(trimmed);
  if (trimmed.startsWith('"')) return parseDoubleQuotedEnvValue(trimmed);
  return trimmed.replace(/\s+#.*$/, "").trim();
}

function statEnvFileSafe(resolved) {
  try {
    return { ok: true, st: fs.statSync(resolved) };
  } catch (err) {
    return { ok: false, status: err?.code === "ENOENT" ? "missing" : "unreadable" };
  }
}

function readValidEnvFileText(resolved) {
  const statRes = statEnvFileSafe(resolved);
  if (!statRes.ok) return { ok: false, status: statRes.status, mode: null };
  const { st } = statRes;
  if (!st.isFile() || st.size > MAX_ENV_FILE_BYTES) return { ok: false, status: "unreadable", mode: st.mode };
  try {
    return { ok: true, text: stripBom(fs.readFileSync(resolved, "utf8")), mode: st.mode };
  } catch {
    return { ok: false, status: "unreadable", mode: st.mode };
  }
}

function scanEnvLinesForVar(text, varName) {
  let found = "";
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (m && m[1] === varName) found = parseEnvFileValue(m[2]);
  }
  return found;
}

export function readEnvVarFromFile(rawPath, varName, homeDir) {
  if (typeof rawPath !== "string" || !rawPath.trim()) {
    return { value: "", path: null, status: "unset", mode: null };
  }
  const resolved = resolveHomeFilePath(rawPath, homeDir);
  if (!resolved) return { value: "", path: null, status: "invalid_path", mode: null };
  const fileRes = readValidEnvFileText(resolved);
  if (!fileRes.ok) return { value: "", path: resolved, status: fileRes.status, mode: fileRes.mode };
  const found = scanEnvLinesForVar(fileRes.text, varName);
  return { value: found, path: resolved, status: found ? "loaded" : "not_found_in_file", mode: fileRes.mode };
}

function resolveOmpAgentDir(env, home) {
  const direct = (env.PI_CODING_AGENT_DIR || "").trim();
  if (direct) return path.resolve(direct);
  const cfgDir = (env.PI_CONFIG_DIR || "").trim();
  return cfgDir ? path.join(path.resolve(cfgDir), "agent") : path.join(home, ".omp", "agent");
}

function loadRawDecisionJson(env, home) {
  const geminiOverride = (env.GEMINI_HOME || "").trim();
  const geminiRoot = geminiOverride ? path.resolve(geminiOverride) : path.join(home, ".gemini");
  const geminiPath = path.join(geminiRoot, "config", "decision.json");
  const geminiRaw = readJsonFileSafe(geminiPath);
  if (isPlainObject(geminiRaw)) return { sourcePath: geminiPath, raw: geminiRaw };
  const ompPath = path.join(resolveOmpAgentDir(env, home), "decision.json");
  const ompRaw = readJsonFileSafe(ompPath);
  if (isPlainObject(ompRaw)) return { sourcePath: ompPath, raw: ompRaw };
  return { sourcePath: null, raw: null };
}

function resolveDecisionApiKeyEnvName(raw) {
  const name = typeof raw?.apiKeyEnv === "string" ? raw.apiKeyEnv.trim() : "";
  return VALID_ENV_NAME_RE.test(name) ? name : DEFAULT_POLICY.decisionApiKeyEnv;
}

function parseOptionalMaxItems(rawMaxItems) {
  return rawMaxItems != null ? parsePosInt(rawMaxItems, 40, { min: 1, max: 200 }) : null;
}

function parseDreamSubConfig(dreamSub, rawObj) {
  return {
    timeoutMs: parsePosNum(dreamSub.timeoutMs ?? rawObj.timeoutMs, null, { min: 300, max: 30_000 }),
    learnThreshold: parsePosNum(dreamSub.learnThreshold, null, { min: 0.05, max: 0.98 }),
    negThreshold: parsePosNum(dreamSub.negThreshold, null, { min: 0.05, max: 0.98 }),
    maxItems: parseOptionalMaxItems(dreamSub.maxItems),
    contradictionCheck: typeof dreamSub.contradictionCheck === "boolean" ? dreamSub.contradictionCheck : undefined,
    recallRerank: typeof dreamSub.recallRerank === "boolean" ? dreamSub.recallRerank : undefined,
    recallTimeoutMs: parsePosNum(dreamSub.recallTimeoutMs, null, { min: 300, max: 2_500 }),
  };
}

function resolveHomeForDecision(env, homeDir) {
  return homeDir ?? (env.HOME || env.USERPROFILE || os.homedir());
}

export function loadSharedDecisionConfig(opts = {}) {
  const env = opts.env ?? process.env;
  const home = resolveHomeForDecision(env, opts.homeDir);
  const { sourcePath, raw } = loadRawDecisionJson(env, home);
  const rawObj = raw || {};
  const rawEnvFile = typeof rawObj.apiKeyEnvFile === "string" ? rawObj.apiKeyEnvFile.trim() : "";
  const dreamSub = isPlainObject(rawObj.dreamTriage) ? rawObj.dreamTriage : {};

  return {
    sourcePath,
    enabled: pickBool(dreamSub.enabled, rawObj.enabled, undefined),
    model: typeof rawObj.model === "string" ? rawObj.model.trim() : "",
    apiKeyEnv: resolveDecisionApiKeyEnvName(rawObj),
    apiKeyEnvFile: rawEnvFile ? resolveHomeFilePath(rawEnvFile, home) : null,
    ...parseDreamSubConfig(dreamSub, rawObj),
  };
}

function nonEmptyStr(val, fallback) {
  return typeof val === "string" && val.trim() ? val.trim() : fallback;
}

function buildCorePolicyFromRepo(repoCfg) {
  const cfg = repoCfg || {};
  return {
    auto: pickBool(cfg.auto, undefined, DEFAULT_POLICY.auto),
    minHours: parsePosNum(cfg.minHours, DEFAULT_POLICY.minHours, { min: 0.01 }),
    minSessions: parsePosInt(cfg.minSessions, DEFAULT_POLICY.minSessions, { min: 1 }),
    minStops: parsePosInt(cfg.minStops, DEFAULT_POLICY.minStops, { min: 1 }),
    minCheckpoints: parsePosInt(cfg.minCheckpoints, DEFAULT_POLICY.minCheckpoints, { min: 1 }),
    scanThrottleMs: parsePosNum(cfg.scanThrottleMs, DEFAULT_POLICY.scanThrottleMs, { min: 0 }),
    lockStaleMs: parsePosNum(cfg.lockStaleMs, DEFAULT_POLICY.lockStaleMs, { min: 1000 }),
    maxSessionsRetained: parsePosInt(cfg.maxSessionsRetained, DEFAULT_POLICY.maxSessionsRetained, { min: 5 }),
    maxBackupsRetained: parsePosInt(cfg.maxBackupsRetained, DEFAULT_POLICY.maxBackupsRetained, { min: 1 }),
    maxRunsRetained: parsePosInt(cfg.maxRunsRetained, DEFAULT_POLICY.maxRunsRetained, { min: 10 }),
    maxDeltaLines: parsePosInt(cfg.maxDeltaLines, DEFAULT_POLICY.maxDeltaLines, { min: 20 }),
    maxLineChars: parsePosInt(cfg.maxLineChars, DEFAULT_POLICY.maxLineChars, { min: 80 }),
    toolErrorMaxChars: parsePosInt(cfg.toolErrorMaxChars, DEFAULT_POLICY.toolErrorMaxChars, { min: 80 }),
    checkpointMaxChars: parsePosInt(cfg.checkpointMaxChars, DEFAULT_POLICY.checkpointMaxChars, { min: 120 }),
    extractCheckpoints: pickBool(cfg.extractCheckpoints, undefined, DEFAULT_POLICY.extractCheckpoints),
    extractNegativeConstraints: pickBool(
      cfg.extractNegativeConstraints,
      undefined,
      DEFAULT_POLICY.extractNegativeConstraints,
    ),
    recallOnSessionStart: pickBool(cfg.recallOnSessionStart, undefined, DEFAULT_POLICY.recallOnSessionStart),
    recallMaxItems: parsePosInt(cfg.recallMaxItems, DEFAULT_POLICY.recallMaxItems, { min: 1, max: 10 }),
    recallMaxBytes: parsePosInt(cfg.recallMaxBytes, DEFAULT_POLICY.recallMaxBytes, { min: 120, max: 2048 }),
    jaccardThreshold: parsePosNum(cfg.jaccardThreshold, DEFAULT_POLICY.jaccardThreshold, { min: 0.3, max: 1 }),
    auditPolicyDuplicates: pickBool(cfg.auditPolicyDuplicates, undefined, DEFAULT_POLICY.auditPolicyDuplicates),
    maxIndexLines: parsePosInt(cfg.maxIndexLines, DEFAULT_POLICY.maxIndexLines, { min: 20 }),
    maxIndexBytes: parsePosInt(cfg.maxIndexBytes, DEFAULT_POLICY.maxIndexBytes, { min: 1024 }),
    maxShrinkRatio: parsePosNum(cfg.maxShrinkRatio, DEFAULT_POLICY.maxShrinkRatio, { min: 0.05, max: 0.95 }),
    twoBrainDelegate: pickBool(cfg.twoBrainDelegate, undefined, DEFAULT_POLICY.twoBrainDelegate),
    twoBrainBin: nonEmptyStr(cfg.twoBrainBin, DEFAULT_POLICY.twoBrainBin),
    targets: sanitizeTargets(cfg.targets, DEFAULT_POLICY.targets),
  };
}

function resolveDecisionModelName(repoCfg, sharedDecision) {
  const repoModel = typeof repoCfg?.decisionModel === "string" ? repoCfg.decisionModel.trim() : "";
  return repoModel || sharedDecision.model || DEFAULT_POLICY.decisionModel;
}

function buildDecisionPolicyFromLayers(repoCfg, sharedDecision) {
  const cfg = repoCfg || {};
  return {
    decisionTriage: pickBool(cfg.decisionTriage, sharedDecision.enabled, DEFAULT_POLICY.decisionTriage),
    decisionModel: resolveDecisionModelName(cfg, sharedDecision),
    decisionApiKeyEnv: sharedDecision.apiKeyEnv,
    decisionApiKeyEnvFile: sharedDecision.apiKeyEnvFile,
    decisionLearnThreshold: parsePosNum(
      cfg.decisionLearnThreshold,
      sharedDecision.learnThreshold ?? DEFAULT_POLICY.decisionLearnThreshold,
      { min: 0.05, max: 0.98 },
    ),
    decisionNegThreshold: parsePosNum(
      cfg.decisionNegThreshold,
      sharedDecision.negThreshold ?? DEFAULT_POLICY.decisionNegThreshold,
      { min: 0.05, max: 0.98 },
    ),
    decisionMaxItems: parsePosInt(cfg.decisionMaxItems, sharedDecision.maxItems ?? DEFAULT_POLICY.decisionMaxItems, {
      min: 1,
      max: 200,
    }),
    decisionTimeoutMs: parsePosInt(
      cfg.decisionTimeoutMs,
      sharedDecision.timeoutMs ?? DEFAULT_POLICY.decisionTimeoutMs,
      { min: 500, max: 30_000 },
    ),
    decisionContradictionCheck: pickBool(
      cfg.decisionContradictionCheck,
      sharedDecision.contradictionCheck,
      DEFAULT_POLICY.decisionContradictionCheck,
    ),
    decisionRecallRerank: pickBool(
      cfg.decisionRecallRerank,
      sharedDecision.recallRerank,
      DEFAULT_POLICY.decisionRecallRerank,
    ),
    decisionRecallTimeoutMs: parsePosInt(
      cfg.decisionRecallTimeoutMs,
      sharedDecision.recallTimeoutMs ?? DEFAULT_POLICY.decisionRecallTimeoutMs,
      { min: 300, max: 2_500 },
    ),
  };
}

function inferTargetKind(wsRoot, relPath) {
  const abs = wsRoot ? path.resolve(wsRoot, relPath) : path.resolve(relPath);
  try {
    return fs.existsSync(abs) && fs.statSync(abs).isFile() ? "file" : "dir";
  } catch {
    return "dir";
  }
}

function applyMemoryEnvOverride(policy, wsRoot, env) {
  const memOverride = (env.AGY_DREAM_MEMORY || "").trim();
  if (!memOverride) return;
  const parts = memOverride
    .split(path.delimiter)
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) return;
  const customMutable = parts.map((p) => ({ path: p, kind: inferTargetKind(wsRoot, p), mode: "mutable" }));
  const auditOnly = policy.targets.filter((t) => t.mode === "audit-only");
  policy.targets = ensureProtectedAuditOnly([...customMutable, ...auditOnly]);
}

function applyEnvOverrides(policy, wsRoot, env) {
  policy.auto = parseBoolEnv(env.AGY_DREAM_AUTO, policy.auto);
  policy.recallOnSessionStart = parseBoolEnv(env.AGY_DREAM_RECALL, policy.recallOnSessionStart);
  policy.minHours = parsePosNum(env.AGY_DREAM_MIN_HOURS, policy.minHours, { min: 0.01 });
  policy.minSessions = parsePosInt(env.AGY_DREAM_MIN_SESSIONS, policy.minSessions, { min: 1 });
  policy.minStops = parsePosInt(env.AGY_DREAM_MIN_STOPS, policy.minStops, { min: 1 });
  policy.minCheckpoints = parsePosInt(env.AGY_DREAM_MIN_CHECKPOINTS, policy.minCheckpoints, { min: 1 });
  policy.decisionTriage = parseBoolEnv(env.AGY_DREAM_DECISION_TRIAGE, policy.decisionTriage);
  policy.decisionContradictionCheck = parseBoolEnv(
    env.AGY_DREAM_DECISION_CONTRADICTION,
    policy.decisionContradictionCheck,
  );
  policy.decisionRecallRerank = parseBoolEnv(env.AGY_DREAM_RECALL_RERANK, policy.decisionRecallRerank);
  const envModel = String(
    env.AGY_DREAM_DECISION_MODEL || env.AGY_DECISION_MODEL || env.GEMINI_DECISION_MODEL || "",
  ).trim();
  if (envModel) policy.decisionModel = envModel;
  policy.decisionLearnThreshold = parsePosNum(env.AGY_DREAM_DECISION_LEARN_THRESHOLD, policy.decisionLearnThreshold, {
    min: 0.05,
    max: 0.98,
  });
  policy.decisionNegThreshold = parsePosNum(env.AGY_DREAM_DECISION_NEG_THRESHOLD, policy.decisionNegThreshold, {
    min: 0.05,
    max: 0.98,
  });
  policy.twoBrainDelegate = parseBoolEnv(env.AGY_DREAM_2BRAIN, policy.twoBrainDelegate);
  policy.twoBrainBin = nonEmptyStr(env.AGY_DREAM_2BRAIN_BIN, policy.twoBrainBin);
  applyMemoryEnvOverride(policy, wsRoot, env);
}

export function loadPolicy(wsRoot, env = process.env, opts = {}) {
  const repoCfg = wsRoot ? readJsonFileSafe(path.join(wsRoot, ".agents", "dream.json")) : null;
  const sharedDecision = loadSharedDecisionConfig({ env, homeDir: opts.homeDir });
  const policy = { ...buildCorePolicyFromRepo(repoCfg), ...buildDecisionPolicyFromLayers(repoCfg, sharedDecision) };
  applyEnvOverrides(policy, wsRoot, env);
  return policy;
}

function shannonEntropy(str) {
  const counts = new Map();
  for (const ch of str) counts.set(ch, (counts.get(ch) || 0) + 1);
  let ent = 0;
  for (const c of counts.values()) {
    const p = c / str.length;
    ent -= p * Math.log2(p);
  }
  return ent;
}

function isExemptEntropyToken(tok) {
  if (HEX_ONLY_RE.test(tok) || PATH_LIKE_RE.test(tok)) return true;
  return tok.includes("__") || /^CORTEX_STEP_TYPE_/.test(tok);
}

function isHighEntropySecretToken(tok) {
  if (isExemptEntropyToken(tok)) return false;
  if (!/[A-Z]/.test(tok) || !/[a-z]/.test(tok)) return false;
  if (!/[0-9]/.test(tok)) return false;
  return shannonEntropy(tok) >= 4.2;
}

export function redactSecrets(input) {
  if (typeof input !== "string" || !input) return "";
  let out = input;
  out = out.replace(KNOWN_SECRET_PATTERNS[0], "[REDACTED_PRIVATE_KEY]");
  out = out.replace(KNOWN_SECRET_PATTERNS[1], "$1 [REDACTED_TOKEN]");
  out = out.replace(KNOWN_SECRET_PATTERNS[2], "[REDACTED_KEY]");
  out = out.replace(KNOWN_SECRET_PATTERNS[3], "$1$2[REDACTED]");
  out = out.replace(KNOWN_SECRET_PATTERNS[4], "$1[REDACTED]@");
  return out.replace(/\b[A-Za-z0-9_-]{28,}\b/g, (tok) =>
    isHighEntropySecretToken(tok) ? "[REDACTED_HIGH_ENTROPY]" : tok,
  );
}
