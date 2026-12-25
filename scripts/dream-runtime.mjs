/**
 * Foundational cross-platform runtime, atomic/JSONL I/O, subagent checks,
 * workspace/CE path resolution, and atomic `wx` PID lock helpers for `agy-dream`.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PLUGIN_MANIFEST_CACHE = new Map();
const MAX_FIRST_LINE_BYTES = 256 * 1024;
const FIRST_LINE_CHUNK_BYTES = 64 * 1024;
const DEFAULT_LOCK_STALE_MS = 60 * 60 * 1000;
const SESSION_ID_KEYS = [
  "rootConversationId",
  "root_conversation_id",
  "parentConversationId",
  "parent_conversation_id",
  "conversationId",
  "conversation_id",
];
const SURFACE_DIRS = ["antigravity-cli", "antigravity-ide", "antigravity"];
const BLOCKED_UNIX_ROOTS = [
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
];
const BLOCKED_WIN_ENV_KEYS = ["SystemRoot", "WINDIR", "ProgramFiles", "ProgramFiles(x86)", "ProgramData"];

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

function removeQuietly(filePath) {
  try {
    fs.rmSync(filePath, { force: true });
  } catch {
    // ignore cleanup failure
  }
}

export function writeFileAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const nonce = crypto.randomBytes(4).toString("hex");
  const tmpPath = `${filePath}.tmp.${process.pid}.${nonce}`;
  try {
    fs.writeFileSync(tmpPath, content, "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    removeQuietly(tmpPath);
    throw err;
  }
}

export function appendJsonlSafe(filePath, record) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, `${JSON.stringify(record)}\n`, "utf8");
}

function parseJsonObjectLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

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
    const obj = parseJsonObjectLine(line);
    if (obj) out.push(obj);
  }
  return out;
}

function resolveStartDir(fromMetaUrl) {
  try {
    return path.dirname(fileURLToPath(fromMetaUrl));
  } catch {
    return null;
  }
}

function applyManifestFields(manifest, info) {
  if (typeof manifest.name === "string" && manifest.name.trim()) info.name = manifest.name.trim();
  if (typeof manifest.version === "string" && manifest.version.trim()) info.version = manifest.version.trim();
}

export function readPluginManifest(fromMetaUrl = import.meta.url) {
  const startDir = resolveStartDir(fromMetaUrl);
  if (!startDir) return { name: "agy-dream", version: "unknown" };
  if (PLUGIN_MANIFEST_CACHE.has(startDir)) return PLUGIN_MANIFEST_CACHE.get(startDir);

  let dir = startDir;
  const info = { name: "agy-dream", version: "unknown" };
  for (let depth = 0; depth < 5; depth += 1) {
    const manifest = readJsonFileSafe(path.join(dir, "plugin.json"));
    if (manifest && typeof manifest === "object") {
      applyManifestFields(manifest, info);
      break;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  PLUGIN_MANIFEST_CACHE.set(startDir, info);
  return info;
}

export function readPluginVersion(fromMetaUrl = import.meta.url) {
  return readPluginManifest(fromMetaUrl).version;
}

export function isSubagentPayload(payload) {
  if (payload?.isSubagent === true) return true;
  return typeof payload?.parentConversationId === "string" && payload.parentConversationId.trim().length > 0;
}

export function resolveSharedSessionId(payload) {
  for (const key of SESSION_ID_KEYS) {
    const val = payload?.[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return "";
}

function isUtf16Bom(buf, n) {
  if (n < 2) return false;
  if (buf[0] === 0xff && buf[1] === 0xfe) return true;
  return buf[0] === 0xfe && buf[1] === 0xff;
}

function isUtf8Bom(buf, n) {
  if (n < 3) return false;
  return buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
}

function isPdfHeader(buf, n) {
  return n >= 4 && buf.subarray(0, 4).toString("ascii") === "%PDF";
}

function detectBinaryBuffer(buf, n) {
  if (n <= 0) return false;
  if (isUtf16Bom(buf, n) || isUtf8Bom(buf, n)) return false;
  if (isPdfHeader(buf, n)) return true;
  return buf.subarray(0, n).includes(0);
}

export function isLikelyBinaryFile(filePath) {
  try {
    const fd = fs.openSync(filePath, "r");
    try {
      const buf = Buffer.alloc(512);
      return detectBinaryBuffer(buf, fs.readSync(fd, buf, 0, 512, 0));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

function readNextFirstLineSlice(fd, total) {
  const toRead = Math.min(FIRST_LINE_CHUNK_BYTES, MAX_FIRST_LINE_BYTES - total);
  const buf = Buffer.alloc(toRead);
  const bytesRead = fs.readSync(fd, buf, 0, toRead, total);
  return bytesRead > 0 ? buf.subarray(0, bytesRead) : null;
}

function readFirstLineBounded(fd) {
  const chunks = [];
  let total = 0;
  let foundNewline = false;
  while (total < MAX_FIRST_LINE_BYTES) {
    const slice = readNextFirstLineSlice(fd, total);
    if (!slice) break;
    const nlIdx = slice.indexOf(0x0a);
    if (nlIdx !== -1) {
      chunks.push(slice.subarray(0, nlIdx));
      foundNewline = true;
      break;
    }
    chunks.push(slice);
    total += slice.length;
  }
  if (chunks.length === 0) return "";
  if (!foundNewline && total >= MAX_FIRST_LINE_BYTES) return "";
  return stripBom(Buffer.concat(chunks).toString("utf8")).trim();
}

function isSubagentHeaderEvent(ev) {
  if (ev?.type !== "SYSTEM_MESSAGE") return false;
  if (ev?.source !== "SYSTEM" && ev?.source !== "SYSTEM_SDK") return false;
  return String(ev.content ?? "").includes("not actually sent by the user");
}

export function isSubagentTranscript(transcriptPath) {
  if (!transcriptPath) return false;
  try {
    const fd = fs.openSync(transcriptPath, "r");
    try {
      const firstLine = readFirstLineBounded(fd);
      return firstLine ? isSubagentHeaderEvent(JSON.parse(firstLine)) : false;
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

function isHomeOrUsersParent(norm, homeDir) {
  if (!homeDir) return false;
  const resolvedHome = path.resolve(homeDir);
  if (norm === normRootKey(resolvedHome)) return true;
  const homeParent = path.dirname(resolvedHome);
  if (!homeParent || homeParent === path.parse(homeParent).root) return false;
  const base = path.basename(homeParent).toLowerCase();
  if (base !== "home" && base !== "users") return false;
  return norm === normRootKey(homeParent);
}

function buildBlockedSystemRoots(env) {
  const blocked = new Set([normRootKey(os.tmpdir()), ...BLOCKED_UNIX_ROOTS]);
  for (const key of BLOCKED_WIN_ENV_KEYS) {
    const val = (env?.[key] || "").trim();
    if (val) blocked.add(normRootKey(val));
  }
  return blocked;
}

export function isUnsafeWorkspaceRoot(cwd, homeDir = os.homedir(), env = process.env) {
  if (!cwd || typeof cwd !== "string") return true;
  if (isWslUncPath(cwd)) return true;
  const resolved = path.resolve(cwd);
  if (resolved === path.parse(resolved).root) return true;
  const norm = normRootKey(resolved);
  if (isHomeOrUsersParent(norm, homeDir)) return true;
  return buildBlockedSystemRoots(env).has(norm);
}

function pushTrimmed(list, val) {
  if (typeof val === "string" && val.trim()) list.push(val.trim());
}

function collectWorkspaceCandidateStrings(payload, fallbackCwd) {
  const candidates = [];
  if (Array.isArray(payload?.workspacePaths)) {
    for (const entry of payload.workspacePaths) pushTrimmed(candidates, entry);
  }
  pushTrimmed(candidates, payload?.cwd);
  pushTrimmed(candidates, fallbackCwd);
  return candidates;
}

export function resolveWorkspaceRoot(payload, fallbackCwd = "", opts = {}) {
  const homeDir = opts.homeDir ?? os.homedir();
  const env = opts.env ?? process.env;
  for (const cand of collectWorkspaceCandidateStrings(payload, fallbackCwd)) {
    if (!isUnsafeWorkspaceRoot(cand, homeDir, env)) return path.resolve(cand);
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
  if (process.platform === "win32" || /^[a-zA-Z]:\//.test(norm)) norm = norm.toLowerCase();
  return sha256Text(norm).slice(0, 12);
}

function isExistingDir(cand) {
  try {
    return fs.existsSync(cand) && fs.statSync(cand).isDirectory();
  } catch {
    return false;
  }
}

function probeSingleSurfaceDataDir(env, homeDir, pluginName) {
  const home = homeDir ?? (env.HOME || env.USERPROFILE || os.homedir());
  const geminiOverride = (env.GEMINI_HOME || "").trim();
  const geminiRoot = geminiOverride ? path.resolve(geminiOverride) : path.join(home, ".gemini");
  const existing = SURFACE_DIRS.map((s) => path.join(geminiRoot, s, "plugin_data", pluginName)).filter(isExistingDir);
  return existing.length === 1 ? existing[0] : "";
}

function hasAnyHomeHint(env, homeDir) {
  return Boolean(homeDir || env.GEMINI_HOME || env.HOME || env.USERPROFILE);
}

function resolveDirectDataDir(env) {
  return (env.AGY_DREAM_DATA_DIR || "").trim() || (env.PLUGIN_DATA || "").trim();
}

function resolveFallbackTmpDataDir(pluginName) {
  const uidSuffix = typeof process.getuid === "function" ? `-${process.getuid()}` : "";
  return path.join(os.tmpdir(), `${pluginName}${uidSuffix}`);
}

function resolveBaseDataDir(env, opts, pluginName) {
  const direct = resolveDirectDataDir(env);
  if (direct) return direct;
  const appDataDir = (env.ANTIGRAVITY_APP_DATA_DIR || "").trim();
  if (appDataDir) return path.join(path.resolve(appDataDir), "plugin_data", pluginName);
  if (hasAnyHomeHint(env, opts.homeDir)) {
    const probed = probeSingleSurfaceDataDir(env, opts.homeDir, pluginName);
    if (probed) return probed;
  }
  return resolveFallbackTmpDataDir(pluginName);
}

export function resolveWorkspaceDataDir(wsRoot, env = process.env, opts = {}) {
  const pluginName = readPluginManifest(opts.fromMetaUrl ?? import.meta.url).name;
  return path.join(resolveBaseDataDir(env, opts, pluginName), workspaceHash(wsRoot));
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

function parseLockBody(body) {
  const parts = String(body || "").split(":");
  const holderPid = Number.parseInt(parts[0], 10);
  const generation = parts.length > 1 ? Number.parseInt(parts[1], 10) || 0 : 0;
  return { holderPid, generation };
}

function readLockHolderState(lockPath) {
  const st = fs.statSync(lockPath);
  const body = stripBom(fs.readFileSync(lockPath, "utf8")).trim();
  const { holderPid, generation } = parseLockBody(body);
  return { mtimeMs: st.mtimeMs, holderPid, generation };
}

function lockGenPathFor(lockPath) {
  return path.join(path.dirname(lockPath), ".consolidate-gen");
}

function readLockGeneration(lockPath) {
  try {
    const raw = stripBom(fs.readFileSync(lockGenPathFor(lockPath), "utf8")).trim();
    const parsed = Number.parseInt(raw, 10);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
  } catch {
    return 0;
  }
}

function saveLockGeneration(lockPath, generation) {
  try {
    if (readLockGeneration(lockPath) >= generation) return;
    writeFileAtomic(lockGenPathFor(lockPath), `${generation}\n`);
  } catch {
    // best-effort monotonic counter
  }
}

export function verifyLockOwnership(lockPath, expected) {
  if (!expected || !Number.isInteger(expected.pid)) return false;
  try {
    const state = readLockHolderState(lockPath);
    return state.holderPid === expected.pid && state.generation === (expected.generation ?? 0);
  } catch {
    return false;
  }
}

function isLiveLockHolder(state, nowMs, staleMs, isAlive) {
  if (!Number.isInteger(state.holderPid) || state.holderPid <= 0) return false;
  if (nowMs - state.mtimeMs >= staleMs) return false;
  return isAlive(state.holderPid);
}

export function isLockHeld(
  lockPath,
  nowMs = Date.now(),
  staleMs = DEFAULT_LOCK_STALE_MS,
  isAlive = defaultIsProcessAlive,
) {
  try {
    return isLiveLockHolder(readLockHolderState(lockPath), nowMs, staleMs, isAlive);
  } catch {
    return false;
  }
}

export function lastConsolidatedPathFor(lockPath) {
  return path.join(path.dirname(lockPath), ".last-consolidated");
}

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

function writeExclusivePidLock(lockPath, pid, generation, nowMs) {
  const fd = fs.openSync(lockPath, "wx");
  try {
    fs.writeSync(fd, `${pid}:${generation}\n`, 0, "utf8");
  } finally {
    fs.closeSync(fd);
  }
  const d = new Date(nowMs);
  try {
    fs.utimesSync(lockPath, d, d);
  } catch {
    // ignore utimes error
  }
}

function tryReclaimExistingLock(lockPath, nowMs, staleMs, isAlive) {
  try {
    const state = readLockHolderState(lockPath);
    if (isLiveLockHolder(state, nowMs, staleMs, isAlive)) {
      return { reclaimed: false, result: { acquired: false, reason: "held", holderPid: state.holderPid } };
    }
    fs.rmSync(lockPath, { force: true });
    return { reclaimed: true, prevGeneration: state.generation || 0 };
  } catch {
    return { reclaimed: false, result: { acquired: false, reason: "race" } };
  }
}

export function tryAcquireLock(lockPath, opts = {}) {
  const nowMs = opts.nowMs ?? Date.now();
  const staleMs = opts.staleMs ?? DEFAULT_LOCK_STALE_MS;
  const pid = opts.pid ?? process.pid;
  const isAlive = opts.isAlive ?? defaultIsProcessAlive;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });

  let minGen = readLockGeneration(lockPath);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const generation = Math.max(minGen, readLockGeneration(lockPath)) + 1;
    try {
      writeExclusivePidLock(lockPath, pid, generation, nowMs);
      saveLockGeneration(lockPath, generation);
      return { acquired: true, pid, generation };
    } catch (err) {
      if (err?.code !== "EEXIST") return { acquired: false, reason: "io_error" };
    }
    const reclaim = tryReclaimExistingLock(lockPath, nowMs, staleMs, isAlive);
    if (!reclaim.reclaimed) return reclaim.result;
    minGen = Math.max(minGen, reclaim.prevGeneration || 0);
  }
  return { acquired: false, reason: "race" };
}

export function commitLock(lockPath, opts = {}) {
  if (opts.expectedLock && !verifyLockOwnership(lockPath, opts.expectedLock)) {
    return { committed: false, reason: "fenced_out" };
  }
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
  removeQuietly(lockPath);
  return { committed: true };
}

export function rollbackLock(lockPath, expectedLock = null) {
  if (expectedLock && !verifyLockOwnership(lockPath, expectedLock)) return;
  removeQuietly(lockPath);
}

export function resolveCompactTranscriptPath(transcriptPath) {
  if (typeof transcriptPath !== "string" || !transcriptPath.trim()) return "";
  const trimmed = transcriptPath.trim();
  if (path.basename(trimmed).toLowerCase() !== "transcript_full.jsonl") return trimmed;
  const compactSibling = path.join(path.dirname(trimmed), "transcript.jsonl");
  try {
    return fs.statSync(compactSibling).isFile() ? compactSibling : trimmed;
  } catch {
    return trimmed;
  }
}

function parseYamlDocsRootScalar(raw) {
  const match = /^docs_root:[ \t]*(.+)$/m.exec(raw);
  if (!match) return "";
  const val = match[1].trim();
  const quoted = /^"([^"]+)"(?:\s+#.*)?$|^'([^']+)'(?:\s+#.*)?$/.exec(val);
  if (quoted) return (quoted[1] ?? quoted[2] ?? "").trim();
  return val.replace(/\s+#.*$/, "").trim();
}

function isUnsafeSegment(seg) {
  if (!seg || seg === ".") return true;
  if (seg === "..") return true;
  return seg.toLowerCase() === ".git";
}

function isSafeRelativeDocsRoot(val, posix) {
  if (!posix || posix.startsWith("/")) return false;
  if (path.isAbsolute(val) || /^[a-z]:/i.test(val)) return false;
  return !posix.split("/").some(isUnsafeSegment);
}

function isSymlinkContainedInWs(resolvedWs, resolvedTarget) {
  let cur = resolvedTarget;
  for (;;) {
    try {
      const realRel = path.relative(resolvedWs, fs.realpathSync(cur));
      return !realRel.startsWith("..") && !path.isAbsolute(realRel);
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return true;
      cur = parent;
    }
  }
}

function readCeConfigRaw(wsRoot) {
  const cfgPath = path.join(wsRoot, ".compound-engineering", "config.yaml");
  const st = fs.statSync(cfgPath);
  if (!st.isFile() || st.size === 0) return "";
  if (st.size > 32 * 1024) return "";
  return stripBom(fs.readFileSync(cfgPath, "utf8"));
}

function isRelativePathInsideWs(rel) {
  if (!rel || rel.startsWith("..")) return false;
  return !path.isAbsolute(rel);
}

export function resolveCeDocsRoot(wsRoot) {
  if (!wsRoot || typeof wsRoot !== "string") return "";
  try {
    const raw = readCeConfigRaw(wsRoot);
    if (!raw) return "";
    const val = parseYamlDocsRootScalar(raw);
    const posix = val.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
    if (!isSafeRelativeDocsRoot(val, posix)) return "";
    const resolvedWs = fs.realpathSync(path.resolve(wsRoot));
    const resolvedTarget = path.resolve(resolvedWs, posix);
    if (!isRelativePathInsideWs(path.relative(resolvedWs, resolvedTarget))) return "";
    return isSymlinkContainedInWs(resolvedWs, resolvedTarget) ? posix : "";
  } catch {
    return "";
  }
}
