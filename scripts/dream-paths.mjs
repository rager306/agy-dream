/**
 * Canonical realpath containment, symlink guards, note-tree walking,
 * frontmatter parsing, and authority classification for `agy-dream`.
 */

import fs from "node:fs";
import path from "node:path";

export const IGNORE_DIRS = new Set([".git", "node_modules", ".next", "dist", "build", "target"]);
export const NOTE_EXTS = new Set([".md", ".markdown", ".txt"]);

export function normalizeRel(wsRoot, absPath) {
  return path.relative(wsRoot, absPath).replace(/\\/g, "/");
}

export function normForCompare(p, caseInsensitive = process.platform === "win32") {
  const norm = path.resolve(p).replace(/\\/g, "/").replace(/\/+$/, "");
  return caseInsensitive ? norm.toLowerCase() : norm;
}

export function isInsideDir(parentDir, targetPath, caseInsensitive = process.platform === "win32") {
  const parent = normForCompare(parentDir, caseInsensitive);
  const target = normForCompare(targetPath, caseInsensitive);
  return target === parent || target.startsWith(`${parent}/`);
}

export function canonicalizePath(targetPath) {
  const abs = path.resolve(targetPath);
  const trailing = [];
  let cur = abs;
  for (;;) {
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

function isRelativeInsideRoot(rel) {
  if (!rel || rel.startsWith("..")) return false;
  return !path.isAbsolute(rel);
}

export function hasSymlinkComponent(wsRoot, targetAbs) {
  const rel = path.relative(path.resolve(wsRoot), path.resolve(targetAbs));
  if (!isRelativeInsideRoot(rel)) return false;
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

function isNoteFile(name) {
  return NOTE_EXTS.has(path.extname(name).toLowerCase());
}

function readSortedEntries(dirPath) {
  try {
    return fs.readdirSync(dirPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

function handleWalkEntry(ent, dirPath, out) {
  if (ent.isSymbolicLink()) return;
  const full = path.join(dirPath, ent.name);
  if (ent.isDirectory()) {
    if (!IGNORE_DIRS.has(ent.name)) walkNoteFiles(full, out);
    return;
  }
  if (ent.isFile() && isNoteFile(ent.name)) out.push(full);
}

function walkNoteFiles(dirPath, out) {
  for (const ent of readSortedEntries(dirPath)) {
    handleWalkEntry(ent, dirPath, out);
  }
}

function addUniqueTargetFile(absPath, mode, wsRoot, state) {
  if (state.seen.has(absPath)) return;
  state.seen.add(absPath);
  state.files.push({ absPath, relPath: normalizeRel(wsRoot, absPath), mode });
}

function lstatSafe(absPath) {
  try {
    return fs.lstatSync(absPath);
  } catch {
    return null;
  }
}

function collectSingleTarget(target, wsRoot, realWs, state) {
  const abs = path.resolve(wsRoot, target.path);
  if (!isInsideDir(realWs, canonicalizePath(abs)) || !fs.existsSync(abs)) return;
  const st = lstatSafe(abs);
  if (!st || st.isSymbolicLink()) return;
  if (st.isFile()) {
    addUniqueTargetFile(abs, target.mode, wsRoot, state);
    return;
  }
  if (!st.isDirectory()) return;
  const found = [];
  walkNoteFiles(abs, found);
  for (const f of found) addUniqueTargetFile(f, target.mode, wsRoot, state);
}

export function collectTargetFiles(wsRoot, policy) {
  const state = { seen: new Set(), files: [] };
  const realWs = canonicalizePath(wsRoot);
  for (const target of policy.targets || []) {
    collectSingleTarget(target, wsRoot, realWs, state);
  }
  return state.files;
}

export function parseFrontmatter(raw) {
  const lines = raw.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return null;
  const fields = {};
  const limit = Math.min(lines.length, 60);
  for (let i = 1; i < limit; i += 1) {
    const line = lines[i].trim();
    if (line === "---") return fields;
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const k = line.slice(0, idx).trim();
    const v = line
      .slice(idx + 1)
      .trim()
      .replace(/^["']|["']$/g, "");
    if (k) fields[k] = v;
  }
  return null;
}

function matchesPolicyTarget(target, wsRoot, realTarget, caseInsensitive) {
  const tReal = canonicalizePath(path.resolve(wsRoot, target.path));
  if (target.kind === "file") {
    return normForCompare(realTarget, caseInsensitive) === normForCompare(tReal, caseInsensitive);
  }
  return target.kind === "dir" && isInsideDir(tReal, realTarget, caseInsensitive);
}

function matchesAnyTargetInMode(targets, mode, ctx) {
  for (const target of targets) {
    if (target.mode !== mode) continue;
    if (matchesPolicyTarget(target, ctx.wsRoot, ctx.realTarget, ctx.caseInsensitive)) return true;
  }
  return false;
}

export function classifyPathAuthority(wsRoot, relPath, policy, caseInsensitive = process.platform === "win32") {
  const abs = path.resolve(wsRoot, relPath);
  const realWs = canonicalizePath(wsRoot);
  const realTarget = canonicalizePath(abs);

  if (!isInsideDir(realWs, realTarget, caseInsensitive)) return "out-of-scope";
  if (hasSymlinkComponent(wsRoot, abs)) return "symlink-blocked";

  const targets = policy.targets || [];
  const ctx = { wsRoot, realTarget, caseInsensitive };
  if (matchesAnyTargetInMode(targets, "audit-only", ctx)) return "audit-only";
  if (matchesAnyTargetInMode(targets, "mutable", ctx)) return "mutable";
  return "out-of-scope";
}

export function lookupSourceHash(sourceHashes, normRel, caseInsensitive = process.platform === "win32") {
  if (!sourceHashes || typeof sourceHashes !== "object") return null;
  if (Object.hasOwn(sourceHashes, normRel)) return sourceHashes[normRel];
  if (!caseInsensitive) return null;
  const lower = normRel.toLowerCase();
  const hit = Object.entries(sourceHashes).find(([k]) => k.toLowerCase() === lower);
  return hit ? hit[1] : null;
}

export function countContentLines(text) {
  return String(text ?? "")
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0).length;
}
