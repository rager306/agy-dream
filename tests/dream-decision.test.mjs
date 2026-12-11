import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { renderMarkdownReport, runDreamCycleAsync } from "../scripts/dream-audit.mjs";
import { triageDeltaRecords } from "../scripts/dream-decision.mjs";
import { loadPolicy } from "../scripts/dream-lib.mjs";

test("triageDeltaRecords demotes regex false positives, promotes multilingual constraints, and redacts secrets", async () => {
  const fakeKey = ["ghp", "_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6"].join("");
  let seenBody = null;
  let seenApiKey = "";
  const mockFetch = async (_url, init) => {
    seenApiKey = init.headers["x-goog-api-key"];
    seenBody = JSON.parse(init.body);
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          answers: {
            learn_d1: { type: "noul", noul: 0.14, confidence: 0.86 },
            neg_d1: { type: "noul", noul: 0.05, confidence: 0.95 },
            learn_d2: { type: "noul", noul: 0.89, confidence: 0.89 },
            neg_d2: { type: "noul", noul: 0.72, confidence: 0.72 },
            learn_d3: { type: "noul", noul: 0.84, confidence: 0.84 },
            neg_d3: { type: "noul", noul: 0.08, confidence: 0.92 },
          },
          usage: { total_input_tokens: 4_000 },
        }),
    };
  };

  const records = [
    {
      role: "negative_constraint",
      content: `Health check output: do not worry about optional plugins (${fakeKey})`,
      citation: "c1:1",
    },
    {
      role: "user",
      content: "Keep user chat in Russian and all code/docs strictly in English",
      citation: "c1:2",
    },
    {
      role: "assistant",
      content: "Root cause verified: edit_file Edits[] bypassed single-edit secret checks.",
      citation: "c1:3",
    },
  ];

  const res = await triageDeltaRecords(records, {
    apiKey: "dummy-gemini-key",
    fetchFn: mockFetch,
  });

  assert.equal(res.ok, true);
  assert.equal(seenApiKey, "dummy-gemini-key");
  assert.equal(seenBody.model, "gemini-decision-1");
  assert.equal(seenBody.input.includes(fakeKey), false, "Must redact secrets defensively before network send");

  assert.equal(res.records[0].role, "user", "Regex false positive must be demoted");
  assert.equal(res.records[1].role, "negative_constraint", "Missed standing policy must be promoted");
  assert.equal(res.records[2].decision.durable, true);
  assert.equal(res.durableLearnings.length, 2);
  assert.equal(res.durableLearnings[0].citation, "c1:2");
  assert.equal(res.telemetry.regexFalsePositivesFiltered, 1);
  assert.equal(res.telemetry.constraintsPromoted, 1);
  assert.equal(res.telemetry.inputTokens, 4_000);
});

test("triageDeltaRecords fails open on missing API key, HTTP errors, and prompt blocks", async () => {
  const sample = [{ role: "user", content: "A meaningful engineering note about hooks.", citation: "c1:1" }];

  const noKey = await triageDeltaRecords(sample, { env: {} });
  assert.equal(noKey.ok, false);
  assert.equal(noKey.status, "skipped_no_api_key");
  assert.deepEqual(noKey.records, sample);

  const httpErr = await triageDeltaRecords(sample, {
    apiKey: "dummy-key",
    fetchFn: async () => ({ ok: false, status: 503, text: async () => "Service unavailable" }),
  });
  assert.equal(httpErr.ok, false);
  assert.equal(httpErr.status, "http_error");

  const blocked = await triageDeltaRecords(sample, {
    apiKey: "dummy-key",
    fetchFn: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ prompt_feedback: { block_reason: "SAFETY" }, answers: {} }),
    }),
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.status, "blocked_or_empty");
});

test("runDreamCycleAsync runs opt-in decision triage inside lock and renders High-Signal Learnings", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-dream-dec-"));
  try {
    const ws = path.join(tmp, "ws");
    const dataDir = path.join(tmp, "data");
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    const tpath = path.join(tmp, "transcript.jsonl");
    const rows = [
      {
        type: "USER_INPUT",
        step_index: 1,
        content: "<USER_REQUEST>Always keep user dialogue in Russian and code strictly in English</USER_REQUEST>",
      },
      {
        type: "PLANNER_RESPONSE",
        step_index: 2,
        content: "Fixed PreToolUse Edits[] secret bypass in guard-hook.mjs and verified 100% tests.",
      },
    ];
    fs.writeFileSync(tpath, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
    fs.writeFileSync(
      path.join(dataDir, "sessions.jsonl"),
      `${JSON.stringify({ conversationId: "conv-dec", transcriptPath: tpath, lastSeenAt: Date.now() })}\n`,
      "utf8",
    );

    const env = { AGY_DREAM_DECISION_TRIAGE: "on", GEMINI_API_KEY: "dummy-key" };
    const policy = loadPolicy(ws, env);
    assert.equal(policy.decisionTriage, true);

    const res = await runDreamCycleAsync({
      wsRoot: ws,
      dataDir,
      policy,
      env,
      fetchFn: async () => ({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            answers: {
              learn_d1: { type: "noul", noul: 0.91, confidence: 0.91 },
              neg_d1: { type: "noul", noul: 0.68, confidence: 0.68 },
              learn_d2: { type: "noul", noul: 0.85, confidence: 0.85 },
              neg_d2: { type: "noul", noul: 0.06, confidence: 0.94 },
            },
            usage: { total_input_tokens: 2_500 },
          }),
      }),
    });

    assert.equal(res.status, "completed");
    assert.equal(res.digest.delta.decisionTriage.status, "ok");
    assert.equal(res.digest.delta.negativeConstraints.length, 1);
    assert.equal(res.digest.delta.negativeConstraints[0].confidence, 0.68);
    assert.equal(res.digest.delta.durableLearnings.length, 2);

    const report = renderMarkdownReport(res.digest);
    assert.match(report, /## High-Signal Learnings \(Decision Triage\)/);
    assert.match(report, /Always keep user dialogue in Russian/);
    assert.match(report, /Fixed PreToolUse Edits\[\] secret bypass/);

    // Subsequent cycle with no new steps must NOT re-bill already-triaged records and must preserve durableLearnings
    let secondApiCalls = 0;
    const res2 = await runDreamCycleAsync({
      wsRoot: ws,
      dataDir,
      policy,
      env,
      fetchFn: async () => {
        secondApiCalls += 1;
        return { ok: true, status: 200, text: async () => JSON.stringify({ answers: {} }) };
      },
    });
    assert.equal(secondApiCalls, 0, "Already-triaged records must not be re-billed");
    assert.equal(res2.digest.delta.durableLearnings.length, 2, "Previously triaged durableLearnings must persist");
    assert.equal(res2.digest.delta.decisionTriage.status, "cached");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
