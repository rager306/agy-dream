// agy-dream — shared zero-dep primitives: atomic IO, hybrid JSONL/JSON,
// data-driven policy, secret redaction, subagent checks, and atomic wx PID locks.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PLUGIN_MANIFEST_CACHE = new Map();

/**
 * Read the nearest `plugin.json` manifest upward from a script's `import.meta.url`
 * (cached per directory, never hardcoded).
 */
export function readPluginManifest(fromMetaUrl = import.meta.url) {
  let startDir;
  try {
    startDir = path.dirname(fileURLToPath(fromMetaUrl));
  } catch {
    return { name: "agy-dream", version: "unknown" };
  }
  if (PLUGIN_MANIFEST_CACHE.has(startDir)) return PLUGIN_MANIFEST_CACHE.get(startDir);

  let dir = startDir;
  const info = { name: "agy-dream", version: "unknown" };
  for (let depth = 0; depth < 5; depth += 1) {
    const manifest = readJsonFileSafe(path.join(dir, "plugin.json"));
    if (manifest && typeof manifest === "object") {
      if (typeof manifest.name === "string" && manifest.name.trim()) {
        info.name = manifest.name.trim();
      }
      if (typeof manifest.version === "string" && manifest.version.trim()) {
        info.version = manifest.version.trim();
      }
      break;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  PLUGIN_MANIFEST_CACHE.set(startDir, info);
  return info;
}

/**
 * Read the nearest `plugin.json` version upward from a script's `import.meta.url`
 * (cached per directory, never hardcoded). Falls back to `"unknown"`.
 */
export function readPluginVersion(fromMetaUrl = import.meta.url) {
  return readPluginManifest(fromMetaUrl).version;
}

/**
 * Declarative default policy for agy-dream (overridable via `.agents/dream.json`
 * and `AGY_DREAM_*` environment variables). No hardcoded host paths.
 */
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

export function stripBom(text) {
  return typeof text === "string" && text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export function readJsonFileSafe(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(stripBom(fs.readFileSync(filePath, "utf8")));
  } catch {
    return null;
  }
}

export function writeFileAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const nonce = crypto.randomBytes(4).toString("hex");
  const tmpPath = `${filePath}.tmp.${process.pid}.${nonce}`;
  try {
    fs.writeFileSync(tmpPath, content, "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

/**
 * Lock-free append of one JSONL record (O_APPEND). Safe for concurrent Stop hooks.
 */
export function appendJsonlSafe(filePath, record) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(filePath, `${JSON.stringify(record)}\n`, "utf8");
}

/**
 * Crash-resilient JSONL reader: skips blank or malformed lines instead of failing.
 */
export function readJsonlSafe(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  let raw;
  try {
    raw = stripBom(fs.readFileSync(filePath, "utf8"));
  } catch {
    return [];
  }
  const out = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") out.push(parsed);
    } catch {
      // ignore partial or corrupted line
    }
  }
  return out;
}

export function isSubagentPayload(payload) {
  if (payload?.isSubagent === true) return true;
  return typeof payload?.parentConversationId === "string" && payload.parentConversationId.trim().length > 0;
}

/**
 * Resolve the canonical root session ID across parent, subagent, and /swarm payloads.
 */
export function resolveSharedSessionId(payload) {
  for (const key of [
    "rootConversationId",
    "root_conversation_id",
    "parentConversationId",
    "parent_conversation_id",
    "conversationId",
    "conversation_id",
  ]) {
    const val = payload?.[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return "";
}

/**
 * Fast 512-byte magic/null-byte sniffer to skip binary files safely.
 */
export function isLikelyBinaryFile(filePath) {
  try {
    const fd = fs.openSync(filePath, "r");
    try {
      const buf = Buffer.alloc(512);
      const n = fs.readSync(fd, buf, 0, 512, 0);
      if (n <= 0) return false;
      if (n >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))) return false;
      if (n >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return false;
      if (n >= 4 && buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46) return true;
      for (let i = 0; i < n; i += 1) {
        if (buf[i] === 0) return true;
      }
      return false;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

const MAX_FIRST_LINE_BYTES = 256 * 1024;
const FIRST_LINE_CHUNK_BYTES = 64 * 1024;

/**
 * Detect whether a transcript.jsonl belongs to a spawned subagent conversation
 * without loading the full file (BOM-safe, bounded up to 256 KiB).
 */
export function isSubagentTranscript(transcriptPath) {
  if (!transcriptPath) return false;
  try {
    const fd = fs.openSync(transcriptPath, "r");
    try {
      const chunks = [];
      let total = 0;
      let newlineOffset = -1;
      while (total < MAX_FIRST_LINE_BYTES) {
        const toRead = Math.min(FIRST_LINE_CHUNK_BYTES, MAX_FIRST_LINE_BYTES - total);
        const buf = Buffer.alloc(toRead);
        const bytesRead = fs.readSync(fd, buf, 0, toRead, total);
        if (bytesRead <= 0) break;
        const slice = buf.subarray(0, bytesRead);
        const nlIdx = slice.indexOf(0x0a);
        if (nlIdx !== -1) {
          chunks.push(slice.subarray(0, nlIdx));
          newlineOffset = total + nlIdx;
          break;
        }
        chunks.push(slice);
        total += bytesRead;
      }
      if (chunks.length === 0) return false;
      if (newlineOffset === -1 && total >= MAX_FIRST_LINE_BYTES) return false;
      const firstLine = stripBom(Buffer.concat(chunks).toString("utf8")).trim();
      if (!firstLine) return false;
      const ev = JSON.parse(firstLine);
      return (
        ev?.type === "SYSTEM_MESSAGE" &&
        (ev?.source === "SYSTEM" || ev?.source === "SYSTEM_SDK") &&
        String(ev?.content ?? "").includes("not actually sent by the user")
      );
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

export function isWslUncPath(cwd) {
  if (!cwd || typeof cwd !== "string") return false;
  const norm = cwd.replace(/\//g, "\\").toLowerCase();
  return norm.startsWith("\\\\wsl$\\") || norm.startsWith("\\\\wsl.localhost\\");
}

function normRootKey(dirPath) {
  return String(dirPath || "")
    .replace(/\\/g, "/")
    .replace(/\/+$/, "")
    .toLowerCase();
}

/**
 * Guard against treating OS, filesystem root, $HOME, or raw temp roots as a project workspace.
 */
export function isUnsafeWorkspaceRoot(cwd, homeDir = os.homedir(), env = process.env) {
  if (!cwd || typeof cwd !== "string") return true;
  if (isWslUncPath(cwd)) return true;
  const resolved = path.resolve(cwd);
  const parsed = path.parse(resolved);
  if (resolved === parsed.root) return true;

  const norm = normRootKey(resolved);
  if (homeDir) {
    const resolvedHome = path.resolve(homeDir);
    if (norm === normRootKey(resolvedHome)) return true;
    const homeParent = path.dirname(resolvedHome);
    if (homeParent && homeParent !== path.parse(homeParent).root) {
      const base = path.basename(homeParent).toLowerCase();
      if ((base === "home" || base === "users") && norm === normRootKey(homeParent)) {
        return true;
      }
    }
  }

  const blocked = new Set([
    normRootKey(os.tmpdir()),
    "/tmp",
    "/var",
    "/etc",
    "/usr",
    "/opt",
    "/bin",
    "/sbin",
    "/proc",
    "/sys",
    "/dev",
    "/home",
    "/users",
  ]);
  for (const key of ["SystemRoot", "WINDIR", "ProgramFiles", "ProgramFiles(x86)", "ProgramData"]) {
    const val = (env?.[key] || "").trim();
    if (val) blocked.add(normRootKey(val));
  }
  return blocked.has(norm);
}

export function resolveWorkspaceRoot(payload, fallbackCwd = "", opts = {}) {
  const homeDir = opts.homeDir ?? os.homedir();
  const env = opts.env ?? process.env;
  const candidates = [];
  if (Array.isArray(payload?.workspacePaths)) {
    for (const entry of payload.workspacePaths) {
      if (typeof entry === "string" && entry.trim()) candidates.push(entry.trim());
    }
  }
  if (typeof payload?.cwd === "string" && payload.cwd.trim()) {
    candidates.push(payload.cwd.trim());
  }
  if (typeof fallbackCwd === "string" && fallbackCwd.trim()) {
    candidates.push(fallbackCwd.trim());
  }
  for (const cand of candidates) {
    if (isUnsafeWorkspaceRoot(cand, homeDir, env)) continue;
    return path.resolve(cand);
  }
  return "";
}

export function sha256Text(text) {
  return crypto
    .createHash("sha256")
    .update(String(text ?? ""), "utf8")
    .digest("hex");
}

export function workspaceHash(wsRoot) {
  let norm = path.resolve(wsRoot).replace(/\\/g, "/").replace(/\/+$/, "");
  if (process.platform === "win32" || /^[a-zA-Z]:\//.test(norm)) {
    norm = norm.toLowerCase();
  }
  return sha256Text(norm).slice(0, 12);
}

/**
 * Resolve workspace-scoped writable data directory consistently across plugin hooks
 * (where Antigravity sets `PLUGIN_DATA`) and agent shell CLI runs (where Antigravity
 * sets `ANTIGRAVITY_APP_DATA_DIR` without `PLUGIN_DATA`):
 *   1. Explicit `AGY_DREAM_DATA_DIR`
 *   2. `PLUGIN_DATA`
 *   3. `<ANTIGRAVITY_APP_DATA_DIR>/plugin_data/<plugin-name>`
 *   4. Existing single-surface `<GEMINI_HOME>/antigravity-{cli,ide,app}/plugin_data/<plugin-name>`
 *   5. Per-UID `os.tmpdir()` fallback
 */
export function resolveWorkspaceDataDir(wsRoot, env = process.env, opts = {}) {
  const override = (env.AGY_DREAM_DATA_DIR || "").trim();
  const pluginData = (env.PLUGIN_DATA || "").trim();
  const pluginName = readPluginManifest(opts.fromMetaUrl ?? import.meta.url).name;
  const appDataDir = (env.ANTIGRAVITY_APP_DATA_DIR || "").trim();

  let base = override || pluginData;
  if (!base && appDataDir) {
    base = path.join(path.resolve(appDataDir), "plugin_data", pluginName);
  }
  if (!base && (opts.homeDir || env.GEMINI_HOME || env.HOME || env.USERPROFILE)) {
    const home = opts.homeDir ?? (env.HOME || env.USERPROFILE || os.homedir());
    const geminiRoot = (env.GEMINI_HOME || "").trim()
      ? path.resolve(env.GEMINI_HOME.trim())
      : path.join(home, ".gemini");
    const existing = [];
    for (const surfDir of ["antigravity-cli", "antigravity-ide", "antigravity"]) {
      const cand = path.join(geminiRoot, surfDir, "plugin_data", pluginName);
      try {
        if (fs.existsSync(cand) && fs.statSync(cand).isDirectory()) existing.push(cand);
      } catch {
        // ignore unreadable probe
      }
    }
    if (existing.length === 1) base = existing[0];
  }
  if (!base) {
    const uidSuffix = typeof process.getuid === "function" ? `-${process.getuid()}` : "";
    base = path.join(os.tmpdir(), `${pluginName}${uidSuffix}`);
  }
  return path.join(base, workspaceHash(wsRoot));
}

function parseBoolEnv(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const v = String(raw).trim().toLowerCase();
  if (["0", "false", "no", "off"].includes(v)) return false;
  if (["1", "true", "yes", "on"].includes(v)) return true;
  return fallback;
}

function parsePosNum(raw, fallback, { min = 0, max = Number.POSITIVE_INFINITY } = {}) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max) return fallback;
  return n;
}

function ensureProtectedAuditOnly(targets) {
  const result = targets.map((t) => ({ ...t }));
  const present = new Set(result.filter((t) => t.mode === "audit-only").map((t) => t.path.toLowerCase()));
  for (const prot of PROTECTED_AUDIT_ONLY) {
    if (!present.has(prot.path.toLowerCase())) {
      result.push({ ...prot });
    }
  }
  return result;
}

function sanitizeTargets(rawTargets, fallbackTargets) {
  if (!Array.isArray(rawTargets) || rawTargets.length === 0) {
    return fallbackTargets.map((t) => ({ ...t }));
  }
  const clean = [];
  for (const item of rawTargets) {
    if (!item || typeof item !== "object" || typeof item.path !== "string" || !item.path.trim()) continue;
    const mode = item.mode === "audit-only" ? "audit-only" : "mutable";
    const kind = item.kind === "file" ? "file" : "dir";
    clean.push({ path: item.path.trim(), kind, mode });
  }
  return clean.length > 0 ? ensureProtectedAuditOnly(clean) : fallbackTargets.map((t) => ({ ...t }));
}

const VALID_ENV_NAME_RE = /^[A-Z][A-Z0-9_]{1,63}$/;

const MAX_ENV_FILE_BYTES = 64 * 1024;

function resolveHomeFilePath(rawPath, homeDir) {
  if (typeof rawPath !== "string") return null;
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0") || trimmed === "~") return null;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    if (!homeDir) return null;
    return path.resolve(homeDir, trimmed.slice(2));
  }
  if (!path.isAbsolute(trimmed)) return null;
  return path.resolve(trimmed);
}

function parseEnvFileValue(rawVal) {
  const trimmed = rawVal.trim();
  if (!trimmed || trimmed.startsWith("#")) return "";
  if (trimmed.startsWith("'")) {
    const end = trimmed.indexOf("'", 1);
    return end >= 1 ? trimmed.slice(1, end).trim() : trimmed.slice(1).trim();
  }
  if (trimmed.startsWith('"')) {
    let out = "";
    let escaped = false;
    for (let i = 1; i < trimmed.length; i += 1) {
      const ch = trimmed[i];
      if (escaped) {
        out += ch;
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        break;
      } else {
        out += ch;
      }
    }
    return out.trim();
  }
  return trimmed.replace(/\s+#.*$/, "").trim();
}

export function readEnvVarFromFile(rawPath, varName, homeDir) {
  if (typeof rawPath !== "string" || !rawPath.trim()) {
    return { value: "", path: null, status: "unset", mode: null };
  }
  const resolved = resolveHomeFilePath(rawPath, homeDir);
  if (!resolved) {
    return { value: "", path: null, status: "invalid_path", mode: null };
  }
  let st;
  try {
    st = fs.statSync(resolved);
  } catch (err) {
    return {
      value: "",
      path: resolved,
      status: err?.code === "ENOENT" ? "missing" : "unreadable",
      mode: null,
    };
  }
  if (!st.isFile() || st.size > MAX_ENV_FILE_BYTES) {
    return { value: "", path: resolved, status: "unreadable", mode: st.mode };
  }
  let text;
  try {
    text = stripBom(fs.readFileSync(resolved, "utf8"));
  } catch {
    return { value: "", path: resolved, status: "unreadable", mode: st.mode };
  }
  let found = "";
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m || m[1] !== varName) continue;
    found = parseEnvFileValue(m[2]);
  }
  return {
    value: found,
    path: resolved,
    status: found ? "loaded" : "not_found_in_file",
    mode: st.mode,
  };
}

/**
 * Load non-secret shared Decision API config from `~/.gemini/config/decision.json`
 * (falling back to `~/.omp/agent/decision.json`). Refuses literal `apiKey` fields
 * in config files; secrets are read from `env[apiKeyEnv]` with optional fallback to
 * `apiKeyEnvFile` (an absolute or `~/...` env file declared only in user-global config).
 */
export function loadSharedDecisionConfig(opts = {}) {
  const env = opts.env ?? process.env;
  const home = opts.homeDir ?? (env.HOME || env.USERPROFILE || os.homedir());
  const geminiRoot = (env.GEMINI_HOME || "").trim() ? path.resolve(env.GEMINI_HOME.trim()) : path.join(home, ".gemini");
  const ompAgentDir =
    (env.PI_CODING_AGENT_DIR || "").trim() ||
    ((env.PI_CONFIG_DIR || "").trim()
      ? path.join(env.PI_CONFIG_DIR.trim(), "agent")
      : path.join(home, ".omp", "agent"));

  const geminiPath = path.join(geminiRoot, "config", "decision.json");
  const ompPath = path.join(path.resolve(ompAgentDir), "decision.json");
  let sourcePath = null;
  let raw = readJsonFileSafe(geminiPath);
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    sourcePath = geminiPath;
  } else {
    raw = readJsonFileSafe(ompPath);
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      sourcePath = ompPath;
    } else {
      raw = null;
    }
  }

  const rawEnvName = typeof raw?.apiKeyEnv === "string" ? raw.apiKeyEnv.trim() : "";
  const apiKeyEnv = VALID_ENV_NAME_RE.test(rawEnvName) ? rawEnvName : DEFAULT_POLICY.decisionApiKeyEnv;
  const rawApiKeyEnvFile = typeof raw?.apiKeyEnvFile === "string" ? raw.apiKeyEnvFile.trim() : "";
  const apiKeyEnvFile = rawApiKeyEnvFile ? resolveHomeFilePath(rawApiKeyEnvFile, home) : null;
  const dreamSub = raw?.dreamTriage && typeof raw.dreamTriage === "object" ? raw.dreamTriage : {};
  const enabled =
    typeof dreamSub.enabled === "boolean"
      ? dreamSub.enabled
      : typeof raw?.enabled === "boolean"
        ? raw.enabled
        : undefined;

  return {
    sourcePath,
    enabled,
    model: typeof raw?.model === "string" && raw.model.trim() ? raw.model.trim() : "",
    apiKeyEnv,
    apiKeyEnvFile,
    timeoutMs: parsePosNum(dreamSub.timeoutMs ?? raw?.timeoutMs, null, { min: 500, max: 30_000 }),
    learnThreshold: parsePosNum(dreamSub.learnThreshold, null, { min: 0.05, max: 0.98 }),
    negThreshold: parsePosNum(dreamSub.negThreshold, null, { min: 0.05, max: 0.98 }),
    maxItems: dreamSub.maxItems != null ? Math.floor(parsePosNum(dreamSub.maxItems, 40, { min: 1, max: 200 })) : null,
    contradictionCheck: typeof dreamSub.contradictionCheck === "boolean" ? dreamSub.contradictionCheck : undefined,
    recallRerank: typeof dreamSub.recallRerank === "boolean" ? dreamSub.recallRerank : undefined,
    recallTimeoutMs: parsePosNum(dreamSub.recallTimeoutMs, null, { min: 300, max: 2_500 }),
  };
}

export function loadPolicy(wsRoot, env = process.env, opts = {}) {
  const repoCfg = wsRoot ? readJsonFileSafe(path.join(wsRoot, ".agents", "dream.json")) : null;
  const sharedDecision = loadSharedDecisionConfig({ env, homeDir: opts.homeDir });
  const policy = {
    auto: typeof repoCfg?.auto === "boolean" ? repoCfg.auto : DEFAULT_POLICY.auto,
    minHours: parsePosNum(repoCfg?.minHours, DEFAULT_POLICY.minHours, { min: 0.01 }),
    minSessions: Math.floor(parsePosNum(repoCfg?.minSessions, DEFAULT_POLICY.minSessions, { min: 1 })),
    minStops: Math.floor(parsePosNum(repoCfg?.minStops, DEFAULT_POLICY.minStops, { min: 1 })),
    minCheckpoints: Math.floor(parsePosNum(repoCfg?.minCheckpoints, DEFAULT_POLICY.minCheckpoints, { min: 1 })),
    scanThrottleMs: parsePosNum(repoCfg?.scanThrottleMs, DEFAULT_POLICY.scanThrottleMs, { min: 0 }),
    lockStaleMs: parsePosNum(repoCfg?.lockStaleMs, DEFAULT_POLICY.lockStaleMs, { min: 1000 }),
    maxSessionsRetained: Math.floor(
      parsePosNum(repoCfg?.maxSessionsRetained, DEFAULT_POLICY.maxSessionsRetained, { min: 5 }),
    ),
    maxBackupsRetained: Math.floor(
      parsePosNum(repoCfg?.maxBackupsRetained, DEFAULT_POLICY.maxBackupsRetained, { min: 1 }),
    ),
    maxRunsRetained: Math.floor(parsePosNum(repoCfg?.maxRunsRetained, DEFAULT_POLICY.maxRunsRetained, { min: 10 })),
    maxDeltaLines: Math.floor(parsePosNum(repoCfg?.maxDeltaLines, DEFAULT_POLICY.maxDeltaLines, { min: 20 })),
    maxLineChars: Math.floor(parsePosNum(repoCfg?.maxLineChars, DEFAULT_POLICY.maxLineChars, { min: 80 })),
    toolErrorMaxChars: Math.floor(
      parsePosNum(repoCfg?.toolErrorMaxChars, DEFAULT_POLICY.toolErrorMaxChars, { min: 80 }),
    ),
    checkpointMaxChars: Math.floor(
      parsePosNum(repoCfg?.checkpointMaxChars, DEFAULT_POLICY.checkpointMaxChars, { min: 120 }),
    ),
    extractCheckpoints:
      typeof repoCfg?.extractCheckpoints === "boolean" ? repoCfg.extractCheckpoints : DEFAULT_POLICY.extractCheckpoints,
    extractNegativeConstraints:
      typeof repoCfg?.extractNegativeConstraints === "boolean"
        ? repoCfg.extractNegativeConstraints
        : DEFAULT_POLICY.extractNegativeConstraints,
    decisionTriage:
      typeof repoCfg?.decisionTriage === "boolean"
        ? repoCfg.decisionTriage
        : typeof sharedDecision.enabled === "boolean"
          ? sharedDecision.enabled
          : DEFAULT_POLICY.decisionTriage,
    decisionModel:
      typeof repoCfg?.decisionModel === "string" && repoCfg.decisionModel.trim()
        ? repoCfg.decisionModel.trim()
        : sharedDecision.model || DEFAULT_POLICY.decisionModel,
    decisionApiKeyEnv: sharedDecision.apiKeyEnv,
    decisionApiKeyEnvFile: sharedDecision.apiKeyEnvFile,
    decisionLearnThreshold: parsePosNum(
      repoCfg?.decisionLearnThreshold,
      sharedDecision.learnThreshold ?? DEFAULT_POLICY.decisionLearnThreshold,
      {
        min: 0.05,
        max: 0.98,
      },
    ),
    decisionNegThreshold: parsePosNum(
      repoCfg?.decisionNegThreshold,
      sharedDecision.negThreshold ?? DEFAULT_POLICY.decisionNegThreshold,
      {
        min: 0.05,
        max: 0.98,
      },
    ),
    decisionMaxItems: Math.floor(
      parsePosNum(repoCfg?.decisionMaxItems, sharedDecision.maxItems ?? DEFAULT_POLICY.decisionMaxItems, {
        min: 1,
        max: 200,
      }),
    ),
    decisionTimeoutMs: Math.floor(
      parsePosNum(repoCfg?.decisionTimeoutMs, sharedDecision.timeoutMs ?? DEFAULT_POLICY.decisionTimeoutMs, {
        min: 500,
        max: 30_000,
      }),
    ),
    decisionContradictionCheck:
      typeof repoCfg?.decisionContradictionCheck === "boolean"
        ? repoCfg.decisionContradictionCheck
        : typeof sharedDecision.contradictionCheck === "boolean"
          ? sharedDecision.contradictionCheck
          : DEFAULT_POLICY.decisionContradictionCheck,
    decisionRecallRerank:
      typeof repoCfg?.decisionRecallRerank === "boolean"
        ? repoCfg.decisionRecallRerank
        : typeof sharedDecision.recallRerank === "boolean"
          ? sharedDecision.recallRerank
          : DEFAULT_POLICY.decisionRecallRerank,
    decisionRecallTimeoutMs: Math.floor(
      parsePosNum(
        repoCfg?.decisionRecallTimeoutMs,
        sharedDecision.recallTimeoutMs ?? DEFAULT_POLICY.decisionRecallTimeoutMs,
        { min: 300, max: 2_500 },
      ),
    ),
    recallOnSessionStart:
      typeof repoCfg?.recallOnSessionStart === "boolean"
        ? repoCfg.recallOnSessionStart
        : DEFAULT_POLICY.recallOnSessionStart,
    recallMaxItems: Math.floor(
      parsePosNum(repoCfg?.recallMaxItems, DEFAULT_POLICY.recallMaxItems, { min: 1, max: 10 }),
    ),
    recallMaxBytes: Math.floor(
      parsePosNum(repoCfg?.recallMaxBytes, DEFAULT_POLICY.recallMaxBytes, { min: 120, max: 2048 }),
    ),
    jaccardThreshold: parsePosNum(repoCfg?.jaccardThreshold, DEFAULT_POLICY.jaccardThreshold, { min: 0.3, max: 1 }),
    auditPolicyDuplicates:
      typeof repoCfg?.auditPolicyDuplicates === "boolean"
        ? repoCfg.auditPolicyDuplicates
        : DEFAULT_POLICY.auditPolicyDuplicates,
    maxIndexLines: Math.floor(parsePosNum(repoCfg?.maxIndexLines, DEFAULT_POLICY.maxIndexLines, { min: 20 })),
    maxIndexBytes: Math.floor(parsePosNum(repoCfg?.maxIndexBytes, DEFAULT_POLICY.maxIndexBytes, { min: 1024 })),
    maxShrinkRatio: parsePosNum(repoCfg?.maxShrinkRatio, DEFAULT_POLICY.maxShrinkRatio, { min: 0.05, max: 0.95 }),
    targets: sanitizeTargets(repoCfg?.targets, DEFAULT_POLICY.targets),
  };

  policy.auto = parseBoolEnv(env.AGY_DREAM_AUTO, policy.auto);
  policy.recallOnSessionStart = parseBoolEnv(env.AGY_DREAM_RECALL, policy.recallOnSessionStart);
  policy.minHours = parsePosNum(env.AGY_DREAM_MIN_HOURS, policy.minHours, { min: 0.01 });
  policy.minSessions = Math.floor(parsePosNum(env.AGY_DREAM_MIN_SESSIONS, policy.minSessions, { min: 1 }));
  policy.minStops = Math.floor(parsePosNum(env.AGY_DREAM_MIN_STOPS, policy.minStops, { min: 1 }));
  policy.minCheckpoints = Math.floor(parsePosNum(env.AGY_DREAM_MIN_CHECKPOINTS, policy.minCheckpoints, { min: 1 }));
  policy.decisionTriage = parseBoolEnv(env.AGY_DREAM_DECISION_TRIAGE, policy.decisionTriage);
  policy.decisionContradictionCheck = parseBoolEnv(
    env.AGY_DREAM_DECISION_CONTRADICTION,
    policy.decisionContradictionCheck,
  );
  policy.decisionRecallRerank = parseBoolEnv(env.AGY_DREAM_RECALL_RERANK, policy.decisionRecallRerank);
  const envModel = String(
    env.AGY_DREAM_DECISION_MODEL || env.AGY_DECISION_MODEL || env.GEMINI_DECISION_MODEL || "",
  ).trim();
  if (envModel) {
    policy.decisionModel = envModel;
  }
  policy.decisionLearnThreshold = parsePosNum(env.AGY_DREAM_DECISION_LEARN_THRESHOLD, policy.decisionLearnThreshold, {
    min: 0.05,
    max: 0.98,
  });
  policy.decisionNegThreshold = parsePosNum(env.AGY_DREAM_DECISION_NEG_THRESHOLD, policy.decisionNegThreshold, {
    min: 0.05,
    max: 0.98,
  });

  const memOverride = (env.AGY_DREAM_MEMORY || "").trim();
  if (memOverride) {
    const parts = memOverride
      .split(path.delimiter)
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length > 0) {
      const customMutable = parts.map((p) => {
        const abs = wsRoot ? path.resolve(wsRoot, p) : path.resolve(p);
        let kind = "dir";
        try {
          if (fs.existsSync(abs) && fs.statSync(abs).isFile()) kind = "file";
        } catch {
          // keep default dir
        }
        return { path: p, kind, mode: "mutable" };
      });
      const auditOnly = policy.targets.filter((t) => t.mode === "audit-only");
      policy.targets = ensureProtectedAuditOnly([...customMutable, ...auditOnly]);
    }
  }

  return policy;
}

function shannonEntropy(str) {
  const counts = new Map();
  for (const ch of str) {
    counts.set(ch, (counts.get(ch) || 0) + 1);
  }
  let ent = 0;
  const len = str.length;
  for (const c of counts.values()) {
    const p = c / len;
    ent -= p * Math.log2(p);
  }
  return ent;
}

const KNOWN_SECRET_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
  /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/-]{16,}=*/g,
  /\b(?:gh[pousr]_|github_pat_|sk-(?:proj-|ant-)?|sk_(?:live|test)_|pk_(?:live|test)_|rk_(?:live|test)_|AIza|xox[baprs]-|tvly-|jina_|keen_)[A-Za-z0-9_-]{12,}\b/g,
  /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|passwd|secret[_-]?key)\s*([:=])\s*["']?([^\s"',;]{8,})["']?/gi,
];

const HEX_ONLY_RE = /^[0-9a-f]{24,64}$/i;
const PATH_LIKE_RE = /[\\/]/;

/**
 * Scrub known secret formats and high-entropy standalone tokens before
 * persisting transcript deltas or feeding semantic consolidation.
 */
export function redactSecrets(input) {
  if (typeof input !== "string" || !input) return "";
  let out = input;
  out = out.replace(KNOWN_SECRET_PATTERNS[0], "[REDACTED_PRIVATE_KEY]");
  out = out.replace(KNOWN_SECRET_PATTERNS[1], "$1 [REDACTED_TOKEN]");
  out = out.replace(KNOWN_SECRET_PATTERNS[2], "[REDACTED_KEY]");
  out = out.replace(KNOWN_SECRET_PATTERNS[3], "$1$2[REDACTED]");

  out = out.replace(/\b[A-Za-z0-9_-]{28,}\b/g, (tok) => {
    if (HEX_ONLY_RE.test(tok) || PATH_LIKE_RE.test(tok)) return tok;
    if (tok.includes("__") || /^CORTEX_STEP_TYPE_/.test(tok)) return tok;
    const hasUpper = /[A-Z]/.test(tok);
    const hasLower = /[a-z]/.test(tok);
    const hasDigit = /[0-9]/.test(tok);
    if (hasUpper && hasLower && hasDigit && shannonEntropy(tok) >= 4.2) {
      return "[REDACTED_HIGH_ENTROPY]";
    }
    return tok;
  });
  return out;
}

export function defaultIsProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function isLockHeld(
  lockPath,
  nowMs = Date.now(),
  staleMs = DEFAULT_POLICY.lockStaleMs,
  isAlive = defaultIsProcessAlive,
) {
  try {
    const st = fs.statSync(lockPath);
    const body = stripBom(fs.readFileSync(lockPath, "utf8")).trim();
    const holderPid = Number.parseInt(body, 10);
    return Number.isInteger(holderPid) && holderPid > 0 && nowMs - st.mtimeMs < staleMs && isAlive(holderPid);
  } catch {
    return false;
  }
}

export function lastConsolidatedPathFor(lockPath) {
  return path.join(path.dirname(lockPath), ".last-consolidated");
}

/**
 * Cheap single-stat read of last successful consolidation timestamp.
 * Kept separate from `.consolidate-lock` so a crashed worker never triggers the 24h time gate.
 */
export function readLastConsolidatedAt(dataDirOrLockPath) {
  const target =
    path.basename(dataDirOrLockPath) === ".consolidate-lock"
      ? lastConsolidatedPathFor(dataDirOrLockPath)
      : path.join(dataDirOrLockPath, ".last-consolidated");
  try {
    return fs.statSync(target).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * Atomic O_CREAT|O_EXCL PID lock acquisition with dead-PID and stale-mtime reclaim.
 */
export function tryAcquireLock(lockPath, opts = {}) {
  const nowMs = opts.nowMs ?? Date.now();
  const staleMs = opts.staleMs ?? DEFAULT_POLICY.lockStaleMs;
  const pid = opts.pid ?? process.pid;
  const isAlive = opts.isAlive ?? defaultIsProcessAlive;

  fs.mkdirSync(path.dirname(lockPath), { recursive: true });

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      try {
        fs.writeSync(fd, `${pid}\n`, 0, "utf8");
      } finally {
        fs.closeSync(fd);
      }
      const d = new Date(nowMs);
      try {
        fs.utimesSync(lockPath, d, d);
      } catch {
        // ignore utimes error
      }
      return { acquired: true };
    } catch (err) {
      if (err?.code !== "EEXIST") {
        return { acquired: false, reason: "io_error" };
      }
    }

    // Lock exists: inspect holder PID and age
    try {
      const st = fs.statSync(lockPath);
      const body = stripBom(fs.readFileSync(lockPath, "utf8")).trim();
      const holderPid = Number.parseInt(body, 10);
      if (Number.isInteger(holderPid) && holderPid > 0 && nowMs - st.mtimeMs < staleMs && isAlive(holderPid)) {
        return { acquired: false, reason: "held", holderPid };
      }
      // Dead PID or stale lock: unlink and retry atomic wx once
      fs.rmSync(lockPath, { force: true });
    } catch {
      return { acquired: false, reason: "race" };
    }
  }

  return { acquired: false, reason: "race" };
}

/**
 * Mark consolidation as succeeded (touch `.last-consolidated` to nowMs) and release `.consolidate-lock`.
 */
export function commitLock(lockPath, opts = {}) {
  const nowMs = opts.nowMs ?? Date.now();
  const stampPath = lastConsolidatedPathFor(lockPath);
  try {
    fs.mkdirSync(path.dirname(stampPath), { recursive: true });
    fs.writeFileSync(stampPath, "", "utf8");
    const d = new Date(nowMs);
    fs.utimesSync(stampPath, d, d);
  } catch {
    // best-effort fail-open
  }
  try {
    fs.rmSync(lockPath, { force: true });
  } catch {
    // best-effort fail-open
  }
}

/**
 * Release `.consolidate-lock` on failure without touching `.last-consolidated`
 * so retries are never blocked by the time gate.
 */
export function rollbackLock(lockPath) {
  try {
    fs.rmSync(lockPath, { force: true });
  } catch {
    // best-effort fail-open
  }
}

/**
 * Prefer the compact sibling `transcript.jsonl` over `transcript_full.jsonl`
 * when Antigravity passes the full multi-MB transcript path to hooks.
 */
export function resolveCompactTranscriptPath(transcriptPath) {
  if (typeof transcriptPath !== "string" || !transcriptPath.trim()) return "";
  const trimmed = transcriptPath.trim();
  if (path.basename(trimmed).toLowerCase() === "transcript_full.jsonl") {
    const compactSibling = path.join(path.dirname(trimmed), "transcript.jsonl");
    try {
      if (fs.statSync(compactSibling).isFile()) return compactSibling;
    } catch {
      // fall back to original path
    }
  }
  return trimmed;
}

/**
 * Read a safe repo-relative `docs_root` from `.compound-engineering/config.yaml`
 * (never `config.local.yaml`; rejects absolute paths, `..` traversal, and `.git`).
 */
export function resolveCeDocsRoot(wsRoot) {
  if (!wsRoot || typeof wsRoot !== "string") return "";
  const cfgPath = path.join(wsRoot, ".compound-engineering", "config.yaml");
  try {
    const st = fs.statSync(cfgPath);
    if (!st.isFile() || st.size === 0 || st.size > 32 * 1024) return "";
    const raw = stripBom(fs.readFileSync(cfgPath, "utf8"));
    const match = /^docs_root:[ \t]*(.+)$/m.exec(raw);
    if (!match) return "";
    let val = match[1].trim();
    const quotedMatch = /^"([^"]+)"(?:\s+#.*)?$|^'([^']+)'(?:\s+#.*)?$/.exec(val);
    if (quotedMatch) {
      val = (quotedMatch[1] ?? quotedMatch[2] ?? "").trim();
    } else {
      val = val.replace(/\s+#.*$/, "").trim();
    }
    if (!val) return "";
    const posix = val.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
    if (!posix || path.isAbsolute(val) || /^[a-z]:/i.test(val) || posix.startsWith("/")) return "";
    const parts = posix.split("/");
    if (parts.some((p) => p === "" || p === "." || p === ".." || p.toLowerCase() === ".git")) return "";
    const resolvedWs = fs.realpathSync(path.resolve(wsRoot));
    const resolvedTarget = path.resolve(resolvedWs, posix);
    const rel = path.relative(resolvedWs, resolvedTarget);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return "";
    // Also verify symlink-resolved containment if target or ancestor exists
    let cur = resolvedTarget;
    while (true) {
      try {
        const realCur = fs.realpathSync(cur);
        const realRel = path.relative(resolvedWs, realCur);
        if (realRel.startsWith("..") || path.isAbsolute(realRel)) return "";
        break;
      } catch {
        const parent = path.dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
    }
    return posix;
  } catch {
    return "";
  }
}
