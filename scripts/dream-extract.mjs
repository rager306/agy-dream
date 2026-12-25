// agy-dream — workspace-scoped incremental Antigravity transcript extractor.
// Reads sessions tracked in sessions.jsonl, seeks incrementally by byte offset
// and step watermark in cursor.json, filters high-signal turns, redacts secrets,
// and emits standard JSONL records ({ role, content, ts, citation: "<cid>:<step>" }).
import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_POLICY,
  isSubagentTranscript,
  readJsonlSafe,
  redactSecrets,
  resolveCompactTranscriptPath,
  stripBom,
  writeFileAtomic,
} from "./dream-lib.mjs";

const USER_REQUEST_RE = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i;
const META_BLOCK_RE = /<(?:ADDITIONAL_METADATA|CONTEXT_SUMMARY)>[\s\S]*?<\/(?:ADDITIONAL_METADATA|CONTEXT_SUMMARY)>/gi;
const STEP_META_PREFIX_RE = /^(?:(?:Created|Completed)\s+At:\s*[^\r\n]*\r?\n)+/i;
const READ_FILE_OUTPUT_RE = /^Showing lines \d+-\d+ of \d+/m;
const REAL_CMD_ERROR_RE =
  /(?:(?:^|\n)Command exited with code [1-9]\d*\b|Encountered error in (?:step|tool) execution|rejected by transport)/;
const NEGATIVE_CONSTRAINT_RE =
  /(?:\b(?:never|do\s+not|don't|must\s+not|forbidden|prohibit(?:ed)?)\b|(?:^|[^\p{L}])(?:никогда|не\s+делай|не\s+добавляй|не\s+используй|не\s+трогай|запрещено)(?:$|[^\p{L}]))/iu;
const REJECTED_APPROACH_RE =
  /(?:\b(?:rejected\s+(?:the\s+|using\s+)?(?:approach|option|design|idea|plan|proposal|strategy|pattern|workaround|reranker|patching)|(?:approach|option|design|proposal)\s+(?:was\s+)?rejected|ruled\s+out|abandoned\s+(?:the\s+)?(?:approach|option|plan|idea|attempt)?|dropped\s+(?:the\s+)?(?:approach|option|reranker|idea)|dead\s+end|won't\s+use|decided\s+against|reverted\s+because|did\s+not\s+work\s+because)\b|(?:^|[^\p{L}])(?:отказались\s+от|отклонили\s+(?:подход|вариант|идею|план|решение)|отбросили\s+(?:подход|вариант|идею)|тупик|не\s+подошл[оаи]|решили\s+не\s+использовать)(?:$|[^\p{L}]))/iu;

const CHECKPOINT_BOILERPLATE_RE =
  /^#\s*Resuming from a compaction[\s\S]*?(?=\n#{1,3}\s+(?!Resuming from a compaction|Parent Agent Messages)|$)/i;
const CHECKPOINT_FALLBACK_HEADER_RE = /^#\s*Resuming from a compaction[^\n]*\n+(?:You are continuing work[^\n]*\n+)*/i;

export const MAX_INCREMENTAL_READ_BYTES = 4 * 1024 * 1024;

function stripCheckpointPreamble(raw) {
  const text = String(raw ?? "")
    .replace(/\r\n/g, "\n")
    .trim();
  if (!text) return "";
  if (!/^#\s*Resuming from a compaction/i.test(text)) return text;
  const stripped = text.replace(CHECKPOINT_BOILERPLATE_RE, "").trim();
  if (stripped) return stripped;
  return text.replace(CHECKPOINT_FALLBACK_HEADER_RE, "").trim();
}

function stripStepMetaPrefix(text) {
  return String(text ?? "")
    .replace(STEP_META_PREFIX_RE, "")
    .trim();
}

/**
 * Deduplicate and compact append-only sessions.jsonl inside the locked worker.
 * Keeps the newest entry per conversationId, bounded to maxRetained.
 */
export function compactSessionsJsonl(sessionsPath, maxRetained = DEFAULT_POLICY.maxSessionsRetained, opts = {}) {
  const raw = readJsonlSafe(sessionsPath);
  if (raw.length === 0) return [];
  const pruneMissing = opts.pruneMissing === true;

  const byId = new Map();
  for (const row of raw) {
    const cid = typeof row?.conversationId === "string" ? row.conversationId.trim() : "";
    const tp = typeof row?.transcriptPath === "string" ? row.transcriptPath.trim() : "";
    if (!cid || !tp) continue;
    if (pruneMissing) {
      const eff = resolveCompactTranscriptPath(tp);
      if (!eff || !fs.existsSync(eff)) continue;
    }
    const seen = Number(row.lastSeenAt) || 0;
    const prev = byId.get(cid);
    if (!prev || seen >= prev.lastSeenAt) {
      byId.set(cid, { conversationId: cid, transcriptPath: tp, lastSeenAt: seen });
    }
  }

  const compacted = [...byId.values()].sort((a, b) => a.lastSeenAt - b.lastSeenAt).slice(-Math.max(1, maxRetained));

  if (compacted.length !== raw.length) {
    const content = compacted.map((r) => JSON.stringify(r)).join("\n") + (compacted.length ? "\n" : "");
    writeFileAtomic(sessionsPath, content);
  }
  return compacted;
}

function truncateText(text, maxChars) {
  const clean = String(text ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!clean) return "";
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(20, maxChars - 14)).trimEnd()}...[truncated]`;
}

function extractUserContent(raw) {
  const text = String(raw ?? "");
  const match = USER_REQUEST_RE.exec(text);
  const body = match ? match[1] : text.replace(META_BLOCK_RE, "");
  const trimmed = body.trim();
  if (!trimmed || trimmed === "/compact") return "";
  return trimmed;
}

function normalizeCursorEntry(raw) {
  if (Number.isInteger(raw)) return { step: raw, offset: 0, source: "" };
  if (raw && typeof raw === "object") {
    return {
      step: Number.isInteger(raw.step) ? raw.step : -1,
      offset: Number.isInteger(raw.offset) && raw.offset >= 0 ? raw.offset : 0,
      source: typeof raw.source === "string" ? raw.source : "",
    };
  }
  return { step: -1, offset: 0, source: "" };
}

function computeBoundedReadWindow(fileSize, startOffset, maxBytes) {
  const reset = startOffset > fileSize;
  const baseOffset = reset ? 0 : startOffset;
  const remaining = fileSize - baseOffset;
  if (remaining <= 0) return { readOffset: baseOffset, toRead: 0, skippedPrefix: false, reset };
  if (remaining <= maxBytes) return { readOffset: baseOffset, toRead: remaining, skippedPrefix: false, reset };
  return { readOffset: fileSize - maxBytes, toRead: maxBytes, skippedPrefix: true, reset };
}

function readBufferWindow(filePath, readOffset, toRead) {
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.alloc(toRead);
    let bytesRead = 0;
    while (bytesRead < toRead) {
      const n = fs.readSync(fd, buf, bytesRead, toRead - bytesRead, readOffset + bytesRead);
      if (n <= 0) break;
      bytesRead += n;
    }
    return buf.subarray(0, bytesRead);
  } finally {
    fs.closeSync(fd);
  }
}

function parseSingleLineSlice(slice, readOffset, reset) {
  const candidate = (readOffset === 0 ? stripBom(slice.toString("utf8")) : slice.toString("utf8")).trim();
  if (!candidate) return { rows: [], nextOffset: readOffset, reset };
  try {
    const parsed = JSON.parse(candidate);
    if (parsed && typeof parsed === "object") {
      return { rows: [parsed], nextOffset: readOffset + slice.length, reset };
    }
  } catch {
    // Incomplete trailing line without newline — keep offset unchanged for next read
  }
  return { rows: [], nextOffset: readOffset, reset };
}

function parseCompleteJsonlLines(text) {
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") rows.push(parsed);
    } catch {
      // skip malformed line
    }
  }
  return rows;
}

/**
 * Read complete JSONL rows starting from `startOffset` bytes (bounded to the trailing
 * `maxBytes` window so multi-megabyte unlimited-retention transcripts never stall),
 * advancing `endOffset` only past complete newline-terminated lines.
 */
function readJsonlIncremental(filePath, startOffset = 0, maxBytes = MAX_INCREMENTAL_READ_BYTES) {
  const st = fs.statSync(filePath);
  const win = computeBoundedReadWindow(st.size, startOffset, Math.max(1024, maxBytes));
  if (win.toRead <= 0) return { rows: [], nextOffset: win.readOffset, reset: win.reset };

  const slice = readBufferWindow(filePath, win.readOffset, win.toRead);
  if (slice.length <= 0) return { rows: [], nextOffset: win.readOffset, reset: win.reset };

  const lastNl = slice.lastIndexOf(0x0a);
  if (lastNl === -1) {
    return win.skippedPrefix
      ? { rows: [], nextOffset: win.readOffset + slice.length, reset: win.reset }
      : parseSingleLineSlice(slice, win.readOffset, win.reset);
  }

  let bodyStart = 0;
  if (win.skippedPrefix) {
    const firstNl = slice.indexOf(0x0a);
    bodyStart = firstNl >= 0 && firstNl < lastNl ? firstNl + 1 : lastNl + 1;
  }
  const completeBuf = slice.subarray(bodyStart, lastNl + 1);
  const nextOffset = win.readOffset + lastNl + 1;
  const text =
    win.readOffset === 0 && bodyStart === 0 ? stripBom(completeBuf.toString("utf8")) : completeBuf.toString("utf8");
  return { rows: parseCompleteJsonlLines(text), nextOffset, reset: win.reset };
}

/**
 * Extract high-signal redacted turns from Antigravity transcript.jsonl files
 * incrementally using cursor = { [cid]: { step, offset } }.
 */
export function extractSessionDelta(sessions, cursor = {}, policy = {}) {
  const maxDeltaLines = policy.maxDeltaLines ?? DEFAULT_POLICY.maxDeltaLines;
  const maxLineChars = policy.maxLineChars ?? DEFAULT_POLICY.maxLineChars;
  const toolErrorMaxChars = Math.min(maxLineChars, policy.toolErrorMaxChars ?? DEFAULT_POLICY.toolErrorMaxChars);
  const checkpointMaxChars = policy.checkpointMaxChars ?? DEFAULT_POLICY.checkpointMaxChars;
  const nextCursor = { ...(cursor && typeof cursor === "object" ? cursor : {}) };
  const records = [];
  let sessionsScanned = 0;
  let sessionsWithNewSteps = 0;

  for (const sess of sessions) {
    if (!sess?.conversationId || !sess?.transcriptPath) continue;
    const effectivePath = resolveCompactTranscriptPath(sess.transcriptPath);
    if (!effectivePath || !fs.existsSync(effectivePath)) continue;
    if (isSubagentTranscript(effectivePath)) continue;

    const prev = normalizeCursorEntry(nextCursor[sess.conversationId]);
    const effectiveBase = path.basename(effectivePath).toLowerCase();
    const switchedSource = effectivePath !== sess.transcriptPath && prev.source !== effectiveBase;
    const startOffset = switchedSource ? 0 : prev.offset;
    let rows;
    let nextOffset;
    let wasReset = false;
    try {
      const maxReadBytes = Number.isFinite(policy.maxIncrementalReadBytes)
        ? policy.maxIncrementalReadBytes
        : MAX_INCREMENTAL_READ_BYTES;
      const res = readJsonlIncremental(effectivePath, startOffset, maxReadBytes);
      rows = res.rows;
      nextOffset = res.nextOffset;
      wasReset = res.reset === true;
    } catch {
      continue;
    }

    sessionsScanned += 1;
    const baseStep = wasReset ? -1 : prev.step;
    let maxStep = baseStep;
    let addedForSession = 0;

    for (let i = 0; i < rows.length; i += 1) {
      const ev = rows[i];
      const stepIdx = Number.isInteger(ev.step_index) ? ev.step_index : Math.max(maxStep + 1, baseStep + 1 + i);
      if (stepIdx <= baseStep) continue;
      if (stepIdx > maxStep) maxStep = stepIdx;

      const ts = typeof ev.created_at === "string" ? ev.created_at : "";
      const citation = `${sess.conversationId}:${stepIdx}`;

      if (ev.type === "USER_INPUT") {
        const body = extractUserContent(ev.content);
        if (!body) continue;
        const safeBody = truncateText(redactSecrets(body), maxLineChars);
        const isNeg =
          policy.extractNegativeConstraints !== false && body.length >= 16 && NEGATIVE_CONSTRAINT_RE.test(body);
        const isRejected = body.length >= 20 && REJECTED_APPROACH_RE.test(body);
        records.push({
          role: isNeg ? "negative_constraint" : isRejected ? "rejected_approach" : "user",
          content: safeBody,
          ts,
          citation,
        });
        addedForSession += 1;
      } else if (ev.type === "CHECKPOINT" && policy.extractCheckpoints !== false) {
        const rawCkpt = typeof ev.content === "string" ? ev.content : typeof ev.summary === "string" ? ev.summary : "";
        const body = stripCheckpointPreamble(rawCkpt);
        if (!body) continue;
        records.push({
          role: "checkpoint",
          content: truncateText(redactSecrets(body), checkpointMaxChars),
          ts,
          citation,
        });
        addedForSession += 1;
      } else if (ev.type === "PLANNER_RESPONSE") {
        const rawOut = typeof ev.response === "string" ? ev.response : typeof ev.content === "string" ? ev.content : "";
        const body = rawOut.trim();
        if (!body) continue;
        const isRejected = body.length >= 24 && REJECTED_APPROACH_RE.test(body);
        records.push({
          role: isRejected ? "rejected_approach" : "assistant",
          content: truncateText(redactSecrets(body), maxLineChars),
          ts,
          citation,
        });
        addedForSession += 1;
      } else if (ev.type === "GENERIC") {
        const status = String(ev.status || "").toUpperCase();
        const errField = typeof ev.error === "string" ? ev.error.trim() : "";
        const stripped = stripStepMetaPrefix(typeof ev.content === "string" ? ev.content : "");
        let errText = "";
        if (status === "ERROR" || errField) {
          errText = errField || stripped;
        } else if (stripped && !READ_FILE_OUTPUT_RE.test(stripped) && REAL_CMD_ERROR_RE.test(stripped)) {
          errText = stripped;
        }
        if (!errText) continue;
        records.push({
          role: "tool_error",
          content: truncateText(redactSecrets(errText), toolErrorMaxChars),
          ts,
          citation,
        });
        addedForSession += 1;
      }
    }

    if (wasReset || switchedSource || maxStep > prev.step || nextOffset !== prev.offset) {
      nextCursor[sess.conversationId] = { step: maxStep, offset: nextOffset, source: effectiveBase };
      if (addedForSession > 0) sessionsWithNewSteps += 1;
    }
  }

  const trimmed = records.length > maxDeltaLines ? records.slice(-maxDeltaLines) : records;
  return {
    records: trimmed,
    totalExtracted: records.length,
    nextCursor,
    sessionsScanned,
    sessionsWithNewSteps,
  };
}
