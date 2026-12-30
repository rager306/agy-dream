// agy-dream — opt-in zero-dependency Google `gemini-decision-2` sleep triage,
// pairwise contradiction/supersession check against `docs/solutions/`, and
// optional `SessionStart` semantic recall re-ranking.
// Runs ONLY when explicitly opted in (`~/.gemini/config/decision.json`,
// `.agents/dream.json`, or `AGY_DREAM_DECISION_TRIAGE=on`) and API key env is present.
// Redacts secrets defensively before any network I/O and always fails open.
import os from "node:os";
import { readEnvVarFromFile, redactSecrets } from "./dream-lib.mjs";

export const DEFAULT_DECISIONS_URL = "https://generativelanguage.googleapis.com/v1beta/decisions";
export const DEFAULT_DECISION_MODEL = "gemini-decision-2";
export const LEGACY_DECISION_MODEL = "gemini-decision-1";
export const LOW_CONFIDENCE_ESCALATION_THRESHOLD = 0.68;
export const PRICE_PER_MILLION_INPUT_USD = 0.1;
export const DEFAULT_DECISION_TIMEOUT_MS = 8_000;
export const DEFAULT_DECISION_MAX_ITEMS = 40;
export const DEFAULT_LEARN_THRESHOLD = 0.6;
export const DEFAULT_NEG_THRESHOLD = 0.5;
export const DEFAULT_CONTRADICTION_THRESHOLD = 0.65;
export const DEFAULT_RECALL_RELEVANCE_THRESHOLD = 0.55;

function clampThreshold(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0.05 || n > 0.98) return fallback;
  return n;
}

function estimateCostUsd(inputTokens) {
  const n = Number(inputTokens);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Number(((n / 1_000_000) * PRICE_PER_MILLION_INPUT_USD).toFixed(6));
}

function extractInputTokens(usage, fallbackChars) {
  if (usage && typeof usage === "object") {
    for (const key of ["total_input_tokens", "input_tokens", "prompt_tokens", "total_tokens"]) {
      const n = Number(usage[key]);
      if (Number.isFinite(n) && n > 0) return n;
    }
  }
  return Math.ceil(fallbackChars / 3.5);
}

function collectDurableLearnings(records) {
  const out = [];
  for (const rec of records) {
    if (!rec || typeof rec !== "object") continue;
    if (rec.decision?.durable !== true) continue;
    const pLearn = typeof rec.decision.pLearn === "number" ? rec.decision.pLearn : 0;
    const pNeg = typeof rec.decision.pNeg === "number" ? rec.decision.pNeg : 0;
    const item = {
      citation: rec.citation || "?",
      role: rec.role,
      pLearn: Number(pLearn.toFixed(3)),
      pNeg: Number(pNeg.toFixed(3)),
      content: rec.content,
    };
    if (typeof rec.decision.tier === "string" && rec.decision.tier) item.tier = rec.decision.tier;
    if (typeof rec.decision.tierConf === "number") item.tierConf = Number(rec.decision.tierConf.toFixed(3));
    if (typeof rec.decision.salience === "number") item.salience = Number(rec.decision.salience.toFixed(3));
    if (typeof rec.decision.salienceConf === "number") item.salienceConf = Number(rec.decision.salienceConf.toFixed(3));
    out.push(item);
  }
  out.sort((a, b) => (b.salience ?? -1) - (a.salience ?? -1) || b.pLearn - a.pLearn);
  return out.slice(0, 12);
}

function resolveApiKey(opts = {}) {
  if (Object.hasOwn(opts, "apiKey")) return String(opts.apiKey ?? "").trim();
  const env = opts.env ?? process.env;
  const envName =
    typeof opts.apiKeyEnv === "string" && opts.apiKeyEnv.trim() ? opts.apiKeyEnv.trim() : "GEMINI_API_KEY";
  const fromEnv = String(env?.[envName] ?? "").trim();
  if (fromEnv) return fromEnv;
  if (typeof opts.apiKeyEnvFile === "string" && opts.apiKeyEnvFile.trim()) {
    const homeDir = opts.homeDir ?? (env?.HOME || env?.USERPROFILE || os.homedir());
    return readEnvVarFromFile(opts.apiKeyEnvFile, envName, homeDir).value;
  }
  return "";
}

async function postDecisions({ baseUrl, apiKey, model, input, questions, timeoutMs, fetchFn, allowFallback = true }) {
  const candidateModels =
    allowFallback && model === DEFAULT_DECISION_MODEL ? [DEFAULT_DECISION_MODEL, LEGACY_DECISION_MODEL] : [model];
  const startedAt = Date.now();
  const deadlineAt = startedAt + timeoutMs;
  let activeModel = candidateModels[0];
  let body = "";
  let response;
  let rawText = "";

  for (let i = 0; i < candidateModels.length; i += 1) {
    activeModel = candidateModels[i];
    const remainingMs = Math.max(300, deadlineAt - Date.now());
    body = JSON.stringify({ model: activeModel, input, questions });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`timeout after ${remainingMs}ms`)), remainingMs);
    if (typeof timer.unref === "function") timer.unref();
    try {
      response = await fetchFn(baseUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body,
        signal: controller.signal,
      });
      rawText = await response.text();
    } catch (err) {
      return {
        ok: false,
        status: "error",
        model: activeModel,
        latencyMs: Date.now() - startedAt,
        error: redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 200),
      };
    } finally {
      clearTimeout(timer);
    }
    const canFallback =
      !response.ok &&
      (response.status === 404 || response.status === 429) &&
      i + 1 < candidateModels.length &&
      deadlineAt - Date.now() >= 400;
    if (!canFallback) break;
  }
  const latencyMs = Date.now() - startedAt;

  if (!response.ok) {
    return {
      ok: false,
      status: "http_error",
      model: activeModel,
      httpStatus: response.status,
      latencyMs,
      error: redactSecrets(rawText || "").slice(0, 200),
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, status: "invalid_json", model: activeModel, latencyMs };
  }

  if (parsed?.prompt_feedback?.block_reason || !parsed?.answers || typeof parsed.answers !== "object") {
    return {
      ok: false,
      status: "blocked_or_empty",
      model: activeModel,
      blockReason: parsed?.prompt_feedback?.block_reason || null,
      latencyMs,
    };
  }

  const inputTokens = extractInputTokens(parsed.usage, body.length);
  return {
    ok: true,
    model: activeModel,
    fallbackFrom: activeModel !== model ? model : null,
    answers: parsed.answers,
    latencyMs,
    inputTokens,
    estimatedCostUsd: estimateCostUsd(inputTokens),
  };
}

/**
 * Evaluate redacted session delta records in a single 4-question batched
 * `gemini-decision-2` call (`0` output tokens): `learn` (noul), `neg` (noul),
 * `tier` (choice), and spread-aware `salience` (score). Skips already-triaged
 * records so repeated sleep cycles do not re-bill; always fails open.
 */
export async function triageDeltaRecords(records, opts = {}) {
  const list = Array.isArray(records) ? records : [];
  const existingLearnings = collectDurableLearnings(list);
  const apiKey = resolveApiKey(opts);
  const model = String(opts.model ?? DEFAULT_DECISION_MODEL).trim() || DEFAULT_DECISION_MODEL;
  const baseUrl = String(opts.baseUrl ?? DEFAULT_DECISIONS_URL).trim() || DEFAULT_DECISIONS_URL;
  const timeoutMs = Number.isFinite(opts.timeoutMs)
    ? Math.max(500, Math.min(30_000, opts.timeoutMs))
    : DEFAULT_DECISION_TIMEOUT_MS;
  const maxItems = Number.isFinite(opts.maxItems)
    ? Math.max(1, Math.min(200, Math.floor(opts.maxItems)))
    : DEFAULT_DECISION_MAX_ITEMS;
  const learnThreshold = clampThreshold(opts.learnThreshold, DEFAULT_LEARN_THRESHOLD);
  const negThreshold = clampThreshold(opts.negThreshold, DEFAULT_NEG_THRESHOLD);
  const fetchFn = opts.fetchFn ?? globalThis.fetch;

  if (!apiKey) {
    return {
      ok: false,
      status: "skipped_no_api_key",
      records: list,
      durableLearnings: existingLearnings,
      telemetry: { status: "skipped_no_api_key", model, itemsEvaluated: 0 },
    };
  }
  if (typeof fetchFn !== "function") {
    return {
      ok: false,
      status: "skipped_no_fetch",
      records: list,
      durableLearnings: existingLearnings,
      telemetry: { status: "skipped_no_fetch", model, itemsEvaluated: 0 },
    };
  }

  // Pick untriaged candidate turns (user, negative_constraint, assistant, tool_error),
  // prioritizing existing untriaged regex negative_constraint hits when > maxItems.
  const eligible = [];
  for (let i = 0; i < list.length; i += 1) {
    const rec = list[i];
    if (!rec || typeof rec.content !== "string") continue;
    if (rec.decision && typeof rec.decision === "object" && typeof rec.decision.pLearn === "number") continue;
    if (!["user", "negative_constraint", "rejected_approach", "assistant", "tool_error"].includes(rec.role)) continue;
    const text = redactSecrets(rec.content).replace(/\s+/g, " ").trim();
    if (text.length < 20) continue;
    eligible.push({ idx: i, rec, text: text.slice(0, 420) });
  }

  if (eligible.length === 0) {
    return {
      ok: true,
      status: existingLearnings.length > 0 ? "ok" : "empty",
      records: list,
      durableLearnings: existingLearnings,
      telemetry: {
        status: existingLearnings.length > 0 ? "cached" : "empty",
        model,
        itemsEvaluated: 0,
        durableLearnings: existingLearnings.length,
      },
    };
  }

  let selected;
  if (eligible.length <= maxItems) {
    selected = eligible;
  } else {
    const negHits = eligible.filter((e) => e.rec.role === "negative_constraint").slice(-Math.ceil(maxItems / 2));
    const negIdxSet = new Set(negHits.map((e) => e.idx));
    const remainingSlots = Math.max(0, maxItems - negHits.length);
    const others = eligible.filter((e) => !negIdxSet.has(e.idx)).slice(-remainingSlots);
    selected = [...negHits, ...others].sort((a, b) => a.idx - b.idx);
  }
  const input = selected
    .map((item, pos) => `[d${pos + 1} role=${item.rec.role} citation=${item.rec.citation || "?"}] ${item.text}`)
    .join("\n\n");

  const questions = {};
  for (let pos = 0; pos < selected.length; pos += 1) {
    const qId = `d${pos + 1}`;
    questions[`learn_${qId}`] = {
      type: "noul",
      instructions: `Does item ${qId} contain a durable engineering learning, architecture decision, verified bug root cause, or reusable workflow rule worth storing in repository memory?`,
      criteria: {
        true_description: "Reusable technical fact, verified bug cause, invariant, or standing user preference.",
        false_description: "Routine status update, progress chatter, ephemeral command output, or one-off noise.",
      },
    };
    questions[`neg_${qId}`] = {
      type: "noul",
      instructions: `Does item ${qId} state an explicit ongoing negative constraint, policy boundary, or prohibition for future sessions (something the agent must NOT do or must strictly respect)?`,
      criteria: {
        true_description:
          "Standing rule, prohibition, or explicit language/scope policy from user or verified standard.",
        false_description: "Incidental negation in prose, error log text, hypothetical mention, or code output.",
      },
    };
    questions[`tier_${qId}`] = {
      type: "choice",
      instructions: `Select the single best long-term memory destination tier for item ${qId}.`,
      criteria: {
        none: "Ephemeral chatter, status update, or one-off command — do not store in long-term memory.",
        solution_doc: "Verified bug root cause, integration detail, or architecture lesson for docs/solutions/.",
        agent_rule: "Standing engineering invariant or workflow standard for AGENTS.md / CODING_STANDARDS.md.",
        negative_constraint: "Explicit prohibition or hard policy boundary the agent must never violate.",
      },
    };
    questions[`salience_${qId}`] = {
      type: "score",
      instructions: `Rate the long-term memory salience of item ${qId} for future sessions in this repository.`,
      criteria: [
        "Ephemeral noise or routine output with zero long-term value.",
        "Minor session context useful only for immediate follow-up.",
        "Useful reusable insight, configuration detail, or verified troubleshooting lesson.",
        "Critical architectural invariant, hard policy boundary, or high-impact defect root cause.",
      ],
    };
  }

  const res = await postDecisions({ baseUrl, apiKey, model, input, questions, timeoutMs, fetchFn });
  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      records: list,
      durableLearnings: existingLearnings,
      telemetry: {
        status: res.status,
        model: res.model || model,
        ...(res.fallbackFrom ? { fallbackFrom: res.fallbackFrom } : {}),
        httpStatus: res.httpStatus,
        blockReason: res.blockReason,
        itemsEvaluated: selected.length,
        latencyMs: res.latencyMs,
        error: res.error,
      },
    };
  }

  const nextRecords = list.map((rec) => (rec && typeof rec === "object" ? { ...rec } : rec));
  let regexFalsePositivesFiltered = 0;
  let constraintsPromoted = 0;
  let constraintsConfirmed = 0;
  let escalatedLowConfidence = 0;
  const tierCounts = {};

  for (let pos = 0; pos < selected.length; pos += 1) {
    const { idx, rec } = selected[pos];
    const qId = `d${pos + 1}`;
    const aLearn = res.answers[`learn_${qId}`];
    const aNeg = res.answers[`neg_${qId}`];
    const aTier = res.answers[`tier_${qId}`];
    const aSal = res.answers[`salience_${qId}`];
    const pLearn = typeof aLearn?.noul === "number" && Number.isFinite(aLearn.noul) ? aLearn.noul : null;
    const pNeg = typeof aNeg?.noul === "number" && Number.isFinite(aNeg.noul) ? aNeg.noul : null;
    if (pLearn === null || pNeg === null) continue;
    const learnConf =
      typeof aLearn?.confidence === "number" && Number.isFinite(aLearn.confidence) ? aLearn.confidence : null;
    const negConf = typeof aNeg?.confidence === "number" && Number.isFinite(aNeg.confidence) ? aNeg.confidence : null;

    const updated = nextRecords[idx];
    const wasRegexNeg = rec.role === "negative_constraint";
    const lowConfNegKeep =
      wasRegexNeg && negConf !== null && negConf < LOW_CONFIDENCE_ESCALATION_THRESHOLD && pNeg >= 0.38;
    const isModelNeg = pNeg >= negThreshold || lowConfNegKeep;
    const lowConfLearnKeep = learnConf !== null && learnConf < LOW_CONFIDENCE_ESCALATION_THRESHOLD && pLearn >= 0.42;
    const isDurable = pLearn >= learnThreshold || lowConfLearnKeep;
    const wasEscalated = (lowConfLearnKeep && pLearn < learnThreshold) || (lowConfNegKeep && pNeg < negThreshold);
    if (wasEscalated) escalatedLowConfidence += 1;

    if (wasRegexNeg && !isModelNeg) {
      updated.role = "user";
      regexFalsePositivesFiltered += 1;
    } else if (!wasRegexNeg && isModelNeg && (rec.role === "user" || rec.role === "assistant")) {
      updated.role = "negative_constraint";
      constraintsPromoted += 1;
    } else if (wasRegexNeg && isModelNeg) {
      constraintsConfirmed += 1;
    }

    const decisionObj = {
      pLearn: Number(pLearn.toFixed(3)),
      pNeg: Number(pNeg.toFixed(3)),
      durable: isDurable,
    };
    if (wasEscalated) decisionObj.escalatedLowConfidence = true;
    if (typeof aTier?.choice === "string" && aTier.choice.trim()) {
      decisionObj.tier = aTier.choice.trim();
      tierCounts[decisionObj.tier] = (tierCounts[decisionObj.tier] || 0) + 1;
      if (typeof aTier.confidence === "number" && Number.isFinite(aTier.confidence)) {
        decisionObj.tierConf = Number(aTier.confidence.toFixed(3));
      }
    }
    if (typeof aSal?.score === "number" && Number.isFinite(aSal.score)) {
      decisionObj.salience = Number(aSal.score.toFixed(3));
      if (typeof aSal.confidence === "number" && Number.isFinite(aSal.confidence)) {
        decisionObj.salienceConf = Number(aSal.confidence.toFixed(3));
      }
    }
    updated.decision = decisionObj;
  }

  const durableLearnings = collectDurableLearnings(nextRecords);
  const telemetry = {
    status: "ok",
    model: res.model || model,
    ...(res.fallbackFrom ? { fallbackFrom: res.fallbackFrom } : {}),
    itemsEvaluated: selected.length,
    durableLearnings: durableLearnings.length,
    regexFalsePositivesFiltered,
    constraintsConfirmed,
    constraintsPromoted,
    escalatedLowConfidence,
    tierCounts,
    latencyMs: res.latencyMs,
    inputTokens: res.inputTokens,
    estimatedCostUsd: res.estimatedCostUsd,
  };

  return {
    ok: true,
    status: "ok",
    records: nextRecords,
    durableLearnings,
    telemetry,
  };
}

function extractTokens(text) {
  return new Set(
    String(text || "")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}_-]+/gu, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 4),
  );
}

/**
 * Pairwise contradiction & supersession check between new durable learnings and
 * existing `docs/solutions/*.md` notes in a single `gemini-decision-2` batch.
 * Pre-filters pairs by lexical overlap (capped at 20 pairs) and always fails open.
 */
function attachModelTelemetry(target, res, fallbackModel) {
  target.model = res.model || fallbackModel;
  if (res.fallbackFrom) target.fallbackFrom = res.fallbackFrom;
  return target;
}

export async function checkSolutionContradictions(durableLearnings, existingNotes, opts = {}) {
  const learnings = Array.isArray(durableLearnings) ? durableLearnings.slice(0, 8) : [];
  const notes = Array.isArray(existingNotes) ? existingNotes.slice(0, 16) : [];
  const apiKey = resolveApiKey(opts);
  const model = String(opts.model ?? DEFAULT_DECISION_MODEL).trim() || DEFAULT_DECISION_MODEL;
  const baseUrl = String(opts.baseUrl ?? DEFAULT_DECISIONS_URL).trim() || DEFAULT_DECISIONS_URL;
  const timeoutMs = Number.isFinite(opts.timeoutMs)
    ? Math.max(500, Math.min(30_000, opts.timeoutMs))
    : DEFAULT_DECISION_TIMEOUT_MS;
  const threshold = clampThreshold(opts.threshold, DEFAULT_CONTRADICTION_THRESHOLD);
  const fetchFn = opts.fetchFn ?? globalThis.fetch;

  if (learnings.length === 0 || notes.length === 0) {
    return { ok: true, status: "empty", contradictions: [], telemetry: { status: "empty", pairsEvaluated: 0 } };
  }
  if (!apiKey || typeof fetchFn !== "function") {
    return {
      ok: false,
      status: !apiKey ? "skipped_no_api_key" : "skipped_no_fetch",
      contradictions: [],
      telemetry: { status: !apiKey ? "skipped_no_api_key" : "skipped_no_fetch", pairsEvaluated: 0 },
    };
  }

  const lTokens = learnings.map((l) => extractTokens(l.content));
  const nTokens = notes.map((n) => extractTokens(`${n.title || ""} ${n.relPath || ""} ${n.summary || ""}`));
  const pairs = [];
  for (let li = 0; li < learnings.length; li += 1) {
    for (let ni = 0; ni < notes.length; ni += 1) {
      let overlap = 0;
      for (const tok of lTokens[li]) {
        if (nTokens[ni].has(tok)) overlap += 1;
      }
      if (overlap >= 1) {
        pairs.push({ li, ni, overlap });
      }
    }
  }
  pairs.sort((a, b) => b.overlap - a.overlap);
  const selectedPairs = pairs.slice(0, 20);
  if (selectedPairs.length === 0) {
    return {
      ok: true,
      status: "no_overlap",
      contradictions: [],
      telemetry: { status: "no_overlap", pairsEvaluated: 0 },
    };
  }

  const usedL = [...new Set(selectedPairs.map((p) => p.li))];
  const usedN = [...new Set(selectedPairs.map((p) => p.ni))];
  const inputLines = [
    "=== NEW LEARNINGS ===",
    ...usedL.map(
      (li) =>
        `[L${li + 1} citation=${learnings[li].citation || "?"}] ${redactSecrets(learnings[li].content).replace(/\s+/g, " ").slice(0, 320)}`,
    ),
    "\n=== EXISTING SOLUTION DOCS ===",
    ...usedN.map(
      (ni) =>
        `[N${ni + 1} path=${notes[ni].relPath}] ${redactSecrets(`${notes[ni].title || ""}: ${notes[ni].summary || ""}`)
          .replace(/\s+/g, " ")
          .slice(0, 360)}`,
    ),
  ];

  const questions = {};
  for (const p of selectedPairs) {
    const key = `L${p.li + 1}_N${p.ni + 1}`;
    questions[`contra_${key}`] = {
      type: "noul",
      instructions: `Does new learning L${p.li + 1} directly contradict or invalidate existing solution doc N${p.ni + 1}?`,
      criteria: {
        true_description: "States an incompatible rule, reversed root cause, or directly conflicting fact.",
        false_description: "Compatible, complementary, unrelated, or merely adding detail without conflict.",
      },
    };
    questions[`super_${key}`] = {
      type: "noul",
      instructions: `Does new learning L${p.li + 1} supersede or render existing solution doc N${p.ni + 1} outdated?`,
      criteria: {
        true_description: "Replaces an older workaround, version constraint, or architecture recorded in the doc.",
        false_description: "Existing solution doc remains accurate and current.",
      },
    };
  }

  const res = await postDecisions({
    baseUrl,
    apiKey,
    model,
    input: inputLines.join("\n"),
    questions,
    timeoutMs,
    fetchFn,
  });
  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      contradictions: [],
      telemetry: attachModelTelemetry(
        { status: res.status, pairsEvaluated: selectedPairs.length, latencyMs: res.latencyMs },
        res,
        model,
      ),
    };
  }

  const contradictions = [];
  for (const p of selectedPairs) {
    const key = `L${p.li + 1}_N${p.ni + 1}`;
    const pContra = res.answers[`contra_${key}`]?.noul;
    const pSuper = res.answers[`super_${key}`]?.noul;
    const pc = typeof pContra === "number" && Number.isFinite(pContra) ? pContra : 0;
    const ps = typeof pSuper === "number" && Number.isFinite(pSuper) ? pSuper : 0;
    if (pc >= threshold || ps >= threshold) {
      contradictions.push({
        learningCitation: learnings[p.li].citation || "?",
        learningSnippet: redactSecrets(learnings[p.li].content).replace(/\s+/g, " ").slice(0, 180),
        notePath: notes[p.ni].relPath,
        noteTitle: notes[p.ni].title || notes[p.ni].relPath,
        pContradict: Number(pc.toFixed(3)),
        pSupersede: Number(ps.toFixed(3)),
        kind: pc >= ps ? "contradiction" : "supersession",
      });
    }
  }
  contradictions.sort((a, b) => Math.max(b.pContradict, b.pSupersede) - Math.max(a.pContradict, a.pSupersede));

  return {
    ok: true,
    status: "ok",
    contradictions: contradictions.slice(0, 8),
    telemetry: attachModelTelemetry(
      {
        status: "ok",
        pairsEvaluated: selectedPairs.length,
        flagged: contradictions.length,
        latencyMs: res.latencyMs,
        inputTokens: res.inputTokens,
        estimatedCostUsd: res.estimatedCostUsd,
      },
      res,
      model,
    ),
  };
}

/**
 * Opt-in `SessionStart` semantic recall re-ranker over candidate `docs/solutions/`
 * and `docs/adr/` notes against currently dirty workspace paths (bounded `<=1.5s`,
 * fails open to deterministic path-matched order).
 */
export async function rerankSessionRecallCandidates(candidates, dirtyPaths, opts = {}) {
  const list = Array.isArray(candidates) ? candidates.slice(0, 12) : [];
  const dirty = Array.isArray(dirtyPaths) ? dirtyPaths.slice(0, 20) : [];
  const apiKey = resolveApiKey(opts);
  const model = String(opts.model ?? DEFAULT_DECISION_MODEL).trim() || DEFAULT_DECISION_MODEL;
  const baseUrl = String(opts.baseUrl ?? DEFAULT_DECISIONS_URL).trim() || DEFAULT_DECISIONS_URL;
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? Math.max(300, Math.min(5_000, opts.timeoutMs)) : 1_500;
  const threshold = clampThreshold(opts.threshold, DEFAULT_RECALL_RELEVANCE_THRESHOLD);
  const fetchFn = opts.fetchFn ?? globalThis.fetch;

  if (list.length === 0 || dirty.length === 0 || !apiKey || typeof fetchFn !== "function") {
    return { ok: false, ranked: null };
  }

  const input = [
    "=== ACTIVE MODIFIED FILES ===",
    ...dirty.map((d) => `- ${redactSecrets(d)}`),
    "\n=== CANDIDATE REPOSITORY NOTES ===",
    ...list.map(
      (c, i) =>
        `[C${i + 1}] ${c.relPath} | title=${redactSecrets(c.title).slice(0, 100)} | tags=${(c.tags || []).join(",")} | ${redactSecrets(c.summary || "").slice(0, 180)}`,
    ),
  ].join("\n");

  const questions = {};
  for (let i = 0; i < list.length; i += 1) {
    questions[`rel_c${i + 1}`] = {
      type: "noul",
      instructions: `Is repository note C${i + 1} (${list[i].relPath}) directly relevant to safely editing or debugging the active modified files?`,
      criteria: {
        true_description: "Directly addresses pitfalls, invariants, or architecture for the modified files.",
        false_description: "Unrelated subsystem or superficial keyword overlap.",
      },
    };
  }

  const res = await postDecisions({ baseUrl, apiKey, model, input, questions, timeoutMs, fetchFn });
  if (!res.ok) return { ok: false, ranked: null };

  const scored = [];
  for (let i = 0; i < list.length; i += 1) {
    const p = res.answers[`rel_c${i + 1}`]?.noul;
    if (typeof p === "number" && Number.isFinite(p) && p >= threshold) {
      scored.push({ ...list[i], pRelevant: Number(p.toFixed(3)) });
    }
  }
  scored.sort((a, b) => b.pRelevant - a.pRelevant);
  return attachModelTelemetry({ ok: true, ranked: scored, latencyMs: res.latencyMs }, res, model);
}
