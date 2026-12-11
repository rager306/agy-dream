// agy-dream — opt-in zero-dependency Google `gemini-decision-1` sleep triage.
// Runs ONLY inside the detached Stop worker or async `/dream` CLI when explicitly
// opted in (`decisionTriage: true` or `AGY_DREAM_DECISION_TRIAGE=on`) and
// `GEMINI_API_KEY` is present. Redacts secrets defensively before any network I/O
// and always fails open to deterministic Tier-1 extraction on error or timeout.
import { redactSecrets } from "./dream-lib.mjs";

export const DEFAULT_DECISIONS_URL = "https://generativelanguage.googleapis.com/v1beta/decisions";
export const DEFAULT_DECISION_MODEL = "gemini-decision-1";
export const PRICE_PER_MILLION_INPUT_USD = 0.1;
export const DEFAULT_DECISION_TIMEOUT_MS = 8_000;
export const DEFAULT_DECISION_MAX_ITEMS = 40;
export const DEFAULT_LEARN_THRESHOLD = 0.6;
export const DEFAULT_NEG_THRESHOLD = 0.5;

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
    out.push({
      citation: rec.citation || "?",
      role: rec.role,
      pLearn: Number(pLearn.toFixed(3)),
      pNeg: Number(pNeg.toFixed(3)),
      content: rec.content,
    });
  }
  out.sort((a, b) => b.pLearn - a.pLearn);
  return out.slice(0, 12);
}

/**
 * Evaluate redacted session delta records in a single batched `gemini-decision-1`
 * call (`0` output tokens). Skips already-triaged records so repeated sleep cycles
 * do not re-bill or drop earlier durable learnings; always fails open without throwing.
 */
export async function triageDeltaRecords(records, opts = {}) {
  const list = Array.isArray(records) ? records : [];
  const existingLearnings = collectDurableLearnings(list);
  const env = opts.env ?? process.env;
  const apiKey = String(opts.apiKey ?? env?.GEMINI_API_KEY ?? "").trim();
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
    if (!["user", "negative_constraint", "assistant", "tool_error"].includes(rec.role)) continue;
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
  }

  const body = JSON.stringify({ model, input, questions });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`timeout after ${timeoutMs}ms`)), timeoutMs);
  if (typeof timer.unref === "function") timer.unref();

  const startedAt = Date.now();
  let response;
  let rawText;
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
      records: list,
      durableLearnings: [],
      telemetry: {
        status: "error",
        model,
        itemsEvaluated: selected.length,
        latencyMs: Date.now() - startedAt,
        error: redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 200),
      },
    };
  } finally {
    clearTimeout(timer);
  }
  const latencyMs = Date.now() - startedAt;

  if (!response.ok) {
    return {
      ok: false,
      status: "http_error",
      records: list,
      durableLearnings: [],
      telemetry: {
        status: "http_error",
        model,
        httpStatus: response.status,
        itemsEvaluated: selected.length,
        latencyMs,
        error: redactSecrets(rawText || "").slice(0, 200),
      },
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return {
      ok: false,
      status: "invalid_json",
      records: list,
      durableLearnings: [],
      telemetry: { status: "invalid_json", model, itemsEvaluated: selected.length, latencyMs },
    };
  }

  if (parsed?.prompt_feedback?.block_reason || !parsed?.answers || typeof parsed.answers !== "object") {
    return {
      ok: false,
      status: "blocked_or_empty",
      records: list,
      durableLearnings: [],
      telemetry: {
        status: "blocked_or_empty",
        model,
        blockReason: parsed?.prompt_feedback?.block_reason || null,
        itemsEvaluated: selected.length,
        latencyMs,
      },
    };
  }

  const nextRecords = list.map((rec) => (rec && typeof rec === "object" ? { ...rec } : rec));
  let regexFalsePositivesFiltered = 0;
  let constraintsPromoted = 0;
  let constraintsConfirmed = 0;

  for (let pos = 0; pos < selected.length; pos += 1) {
    const { idx, rec } = selected[pos];
    const qId = `d${pos + 1}`;
    const aLearn = parsed.answers[`learn_${qId}`];
    const aNeg = parsed.answers[`neg_${qId}`];
    const pLearn = typeof aLearn?.noul === "number" && Number.isFinite(aLearn.noul) ? aLearn.noul : null;
    const pNeg = typeof aNeg?.noul === "number" && Number.isFinite(aNeg.noul) ? aNeg.noul : null;
    if (pLearn === null || pNeg === null) continue;

    const updated = nextRecords[idx];
    const wasRegexNeg = rec.role === "negative_constraint";
    const isModelNeg = pNeg >= negThreshold;
    const isDurable = pLearn >= learnThreshold;

    if (wasRegexNeg && !isModelNeg) {
      updated.role = "user";
      regexFalsePositivesFiltered += 1;
    } else if (!wasRegexNeg && isModelNeg && (rec.role === "user" || rec.role === "assistant")) {
      updated.role = "negative_constraint";
      constraintsPromoted += 1;
    } else if (wasRegexNeg && isModelNeg) {
      constraintsConfirmed += 1;
    }

    updated.decision = {
      pLearn: Number(pLearn.toFixed(3)),
      pNeg: Number(pNeg.toFixed(3)),
      durable: isDurable,
    };
  }

  const durableLearnings = collectDurableLearnings(nextRecords);
  const inputTokens = extractInputTokens(parsed.usage, body.length);
  const telemetry = {
    status: "ok",
    model,
    itemsEvaluated: selected.length,
    durableLearnings: durableLearnings.length,
    regexFalsePositivesFiltered,
    constraintsConfirmed,
    constraintsPromoted,
    latencyMs,
    inputTokens,
    estimatedCostUsd: estimateCostUsd(inputTokens),
  };

  return {
    ok: true,
    status: "ok",
    records: nextRecords,
    durableLearnings,
    telemetry,
  };
}
