import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  applyChanges,
  renderMarkdownReport,
  runDreamCycleAsync,
  verifyClaimGrounding,
} from "../scripts/dream-audit.mjs";
import { checkSolutionContradictions, triageDeltaRecords } from "../scripts/dream-decision.mjs";
import { extractSessionDelta } from "../scripts/dream-extract.mjs";
import { handleSessionStartAsync } from "../scripts/dream-hook.mjs";
import { loadPolicy, loadSharedDecisionConfig } from "../scripts/dream-lib.mjs";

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
            tier_d1: { type: "choice", choice: "none", probabilities: { none: 0.92 }, confidence: 0.92 },
            salience_d1: { type: "score", score: 0.4, confidence: 0.85 },
            learn_d2: { type: "noul", noul: 0.89, confidence: 0.89 },
            neg_d2: { type: "noul", noul: 0.72, confidence: 0.72 },
            tier_d2: { type: "choice", choice: "agent_rule", probabilities: { agent_rule: 0.88 }, confidence: 0.88 },
            salience_d2: { type: "score", score: 2.75, confidence: 0.78 },
            learn_d3: { type: "noul", noul: 0.84, confidence: 0.84 },
            neg_d3: { type: "noul", noul: 0.08, confidence: 0.92 },
            tier_d3: {
              type: "choice",
              choice: "solution_doc",
              probabilities: { solution_doc: 0.85 },
              confidence: 0.85,
            },
            salience_d3: { type: "score", score: 2.4, confidence: 0.71 },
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
  assert.equal(seenBody.model, "gemini-decision-2");
  assert.ok(seenBody.questions.tier_d1?.criteria?.none, "choice question must use criteria map");
  assert.equal(seenBody.questions.salience_d1?.type, "score");
  assert.equal(seenBody.input.includes(fakeKey), false, "Must redact secrets defensively before network send");

  assert.equal(res.records[0].role, "user", "Regex false positive must be demoted");
  assert.equal(res.records[1].role, "negative_constraint", "Missed standing policy must be promoted");
  assert.equal(res.records[2].decision.durable, true);
  assert.equal(res.records[2].decision.tier, "solution_doc");
  assert.equal(res.records[2].decision.salience, 2.4);
  assert.equal(res.durableLearnings.length, 2);
  assert.equal(res.durableLearnings[0].citation, "c1:2");
  assert.equal(res.durableLearnings[0].tier, "agent_rule");
  assert.equal(res.telemetry.tierCounts.agent_rule, 1);
  assert.equal(res.telemetry.tierCounts.solution_doc, 1);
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

test("v1.7.0 loads shared decision.json, flags docs/solutions contradictions, and reranks SessionStart recall", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-dream-v170-"));
  try {
    const geminiHome = path.join(tmp, ".gemini");
    const ws = path.join(tmp, "repo");
    const dataDir = path.join(tmp, "data");
    fs.mkdirSync(path.join(geminiHome, "config"), { recursive: true });
    fs.mkdirSync(path.join(ws, "docs", "solutions"), { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    fs.writeFileSync(
      path.join(geminiHome, "config", "decision.json"),
      JSON.stringify({
        enabled: true,
        model: "gemini-decision-2",
        apiKeyEnv: "CUSTOM_KEY_ENV",
        apiKey: "ignored-literal-secret",
        dreamTriage: { enabled: true, recallRerank: true },
      }),
      "utf8",
    );

    const env = { GEMINI_HOME: geminiHome, HOME: tmp, CUSTOM_KEY_ENV: "dummy-custom-key" };
    const shared = loadSharedDecisionConfig({ env, homeDir: tmp });
    assert.equal(shared.enabled, true);
    assert.equal(shared.apiKeyEnv, "CUSTOM_KEY_ENV");

    const policy = loadPolicy(ws, env, { homeDir: tmp });
    assert.equal(policy.decisionTriage, true);
    assert.equal(policy.decisionModel, "gemini-decision-2");
    assert.equal(policy.decisionApiKeyEnv, "CUSTOM_KEY_ENV");
    assert.equal(policy.decisionRecallRerank, true);

    // Pairwise contradiction check against existing docs/solutions/*.md
    const contra = await checkSolutionContradictions(
      [{ citation: "c1:9", content: "Never use legacy-hook-v1 in PreToolUse; switch to guard-hook v2." }],
      [
        {
          relPath: "docs/solutions/legacy-hook.md",
          title: "Legacy Hook Setup",
          summary: "Always configure legacy-hook-v1 for PreToolUse checks.",
        },
      ],
      {
        env,
        apiKeyEnv: policy.decisionApiKeyEnv,
        fetchFn: async () => ({
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              answers: {
                contra_L1_N1: { type: "noul", noul: 0.91, confidence: 0.91 },
                super_L1_N1: { type: "noul", noul: 0.87, confidence: 0.87 },
              },
              usage: { total_input_tokens: 600 },
            }),
        }),
      },
    );
    assert.equal(contra.ok, true);
    assert.equal(contra.contradictions.length, 1);
    assert.equal(contra.contradictions[0].kind, "contradiction");
    assert.equal(contra.contradictions[0].notePath, "docs/solutions/legacy-hook.md");

    // Opt-in SessionStart semantic recall re-ranking
    fs.writeFileSync(
      path.join(ws, "docs", "solutions", "auth-pitfall.md"),
      "---\ntitle: OAuth Token Refresh Pitfall\ntags: [oauth, auth]\n---\nRefresh tokens rotate on retry.\n",
      "utf8",
    );
    const startRes = await handleSessionStartAsync(
      { workspacePaths: [ws] },
      {
        env,
        policy,
        dataDir,
        dirtyPaths: ["src/session/token-manager.mjs"],
        fetchFn: async () => ({
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              answers: { rel_c1: { type: "noul", noul: 0.88, confidence: 0.88 } },
              usage: { total_input_tokens: 400 },
            }),
        }),
      },
    );
    assert.equal(startRes.action, "recalled");
    assert.match(startRes.output.injectSteps[0].systemMessage.systemMessage, /semantic p=0\.88/);
    assert.match(startRes.output.injectSteps[0].systemMessage.systemMessage, /auth-pitfall\.md/);

    // Fail-open fallback to deterministic recall on HTTP 500
    const fallbackRes = await handleSessionStartAsync(
      { workspacePaths: [ws] },
      {
        env,
        policy,
        dataDir,
        dirtyPaths: ["src/oauth/refresh.mjs"],
        fetchFn: async () => ({ ok: false, status: 500, text: async () => "boom" }),
      },
    );
    assert.equal(fallbackRes.action, "recalled");
    assert.match(fallbackRes.output.injectSteps[0].systemMessage.systemMessage, /matches src\/oauth\/refresh\.mjs/);

    // Cached delta must not re-bill contradiction checks, and applyChanges must clear contradictions
    const tpath = path.join(tmp, "contra-transcript.jsonl");
    fs.writeFileSync(
      tpath,
      `${JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 1, content: "Verified oauth refresh token pitfall requires backoff instead of immediate retry." })}\n`,
      "utf8",
    );
    fs.writeFileSync(
      path.join(dataDir, "sessions.jsonl"),
      `${JSON.stringify({ conversationId: "conv-c", transcriptPath: tpath, lastSeenAt: Date.now() })}\n`,
      "utf8",
    );
    let apiCalls = 0;
    const cycle1 = await runDreamCycleAsync({
      wsRoot: ws,
      dataDir,
      policy,
      env,
      fetchFn: async (_u, init) => {
        apiCalls += 1;
        const body = JSON.parse(init.body);
        if (body.questions.learn_d1) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                answers: {
                  learn_d1: { type: "noul", noul: 0.9, confidence: 0.9 },
                  neg_d1: { type: "noul", noul: 0.1, confidence: 0.9 },
                  tier_d1: { type: "choice", choice: "solution_doc", confidence: 0.9 },
                  salience_d1: { type: "score", score: 2.5, confidence: 0.8 },
                },
              }),
          };
        }
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              answers: {
                contra_L1_N1: { type: "noul", noul: 0.88, confidence: 0.88 },
                super_L1_N1: { type: "noul", noul: 0.72, confidence: 0.72 },
              },
            }),
        };
      },
    });
    assert.equal(apiCalls, 2);
    assert.equal(cycle1.digest.delta.contradictions.length, 1);

    // Second run on cached delta makes 0 API calls (neither triage nor contradiction re-billed)
    await runDreamCycleAsync({
      wsRoot: ws,
      dataDir,
      policy,
      env,
      fetchFn: async () => {
        apiCalls += 1;
        return { ok: true, status: 200, text: async () => JSON.stringify({ answers: {} }) };
      },
    });
    assert.equal(apiCalls, 2, "Cached delta must not re-bill triage or contradiction checks");

    // applyChanges clears contradictions from digest and re-rendered report
    const applyRes = applyChanges({
      wsRoot: ws,
      dataDir,
      policy,
      changes: [
        {
          relPath: "docs/solutions/auth-pitfall.md",
          content: "---\ntitle: OAuth Token Refresh Pitfall\ntags: [oauth, auth]\n---\nUse backoff on retry.\n",
        },
      ],
    });
    assert.equal(applyRes.ok, true);
    const updatedReport = fs.readFileSync(path.join(dataDir, "dream-report.md"), "utf8");
    assert.equal(updatedReport.includes("Potential Contradictions"), false);

    // ~/.omp/agent/decision.json fallback when ~/.gemini/config/decision.json is absent
    const ompOnlyTmp = path.join(tmp, "omp-only");
    const ompAgentDir = path.join(ompOnlyTmp, ".omp", "agent");
    fs.mkdirSync(ompAgentDir, { recursive: true });
    fs.writeFileSync(
      path.join(ompAgentDir, "decision.json"),
      JSON.stringify({ enabled: true, model: "gemini-decision-2" }),
      "utf8",
    );
    const ompShared = loadSharedDecisionConfig({
      env: { GEMINI_HOME: path.join(ompOnlyTmp, ".gemini"), PI_CODING_AGENT_DIR: ompAgentDir },
      homeDir: ompOnlyTmp,
    });
    assert.equal(ompShared.enabled, true);
    assert.equal(ompShared.model, "gemini-decision-2");

    // v1.7.1: apiKeyEnvFile fallback in decision.json resolves key without embedding secret in policy
    const envFileDir = path.join(ompOnlyTmp, ".config", "env");
    fs.mkdirSync(envFileDir, { recursive: true });
    const secPath = path.join(envFileDir, "secrets.env");
    fs.writeFileSync(secPath, 'export GEMINI_API_KEY="dream-file-secret"\n', { encoding: "utf8", mode: 0o600 });
    fs.writeFileSync(
      path.join(ompAgentDir, "decision.json"),
      JSON.stringify({
        enabled: true,
        model: "gemini-decision-2",
        apiKeyEnv: "GEMINI_API_KEY",
        apiKeyEnvFile: "~/.config/env/secrets.env",
      }),
      "utf8",
    );
    const filePolicy = loadPolicy(
      ws,
      { GEMINI_HOME: path.join(ompOnlyTmp, ".gemini"), PI_CODING_AGENT_DIR: ompAgentDir },
      { homeDir: ompOnlyTmp },
    );
    assert.equal(filePolicy.decisionApiKeyEnvFile, secPath);
    assert.equal(JSON.stringify(filePolicy).includes("dream-file-secret"), false);
    let seenHeaderKey = "";
    const fileTriage = await triageDeltaRecords(
      [{ kind: "negative_constraint", role: "user", content: "Never commit real tokens" }],
      {
        env: { HOME: ompOnlyTmp },
        apiKeyEnv: filePolicy.decisionApiKeyEnv,
        apiKeyEnvFile: "~/.config/env/secrets.env",
        fetchFn: async (_url, init) => {
          seenHeaderKey = init.headers["x-goog-api-key"];
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                answers: {
                  learn_d1: { type: "noul", noul: 0.9, confidence: 0.9 },
                  neg_d1: { type: "noul", noul: 0.9, confidence: 0.9 },
                },
              }),
          };
        },
      },
    );
    assert.equal(fileTriage.ok, true);
    assert.equal(seenHeaderKey, "dream-file-secret");
    assert.equal(fileTriage.durableLearnings.length, 1);

    // Relative apiKeyEnvFile paths are rejected
    fs.writeFileSync(
      path.join(ompAgentDir, "decision.json"),
      JSON.stringify({ enabled: true, apiKeyEnvFile: "./relative-secrets.env" }),
      "utf8",
    );
    const badShared = loadSharedDecisionConfig({
      env: { GEMINI_HOME: path.join(ompOnlyTmp, ".gemini"), PI_CODING_AGENT_DIR: ompAgentDir },
      homeDir: ompOnlyTmp,
    });
    assert.equal(badShared.apiKeyEnvFile, null);

    // v1.8.0: 429 cascade -> gemini-decision-1 + low-confidence (< 0.68) fail-safe escalation
    const dreamModels = [];
    const escRes = await triageDeltaRecords(
      [{ role: "user", content: "Subtle cache invalidation edge case on port 8765 after restart.", citation: "c:1" }],
      {
        apiKey: "dummy-key",
        fetchFn: async (_url, init) => {
          const b = JSON.parse(init.body);
          dreamModels.push(b.model);
          if (b.model === "gemini-decision-2") {
            return { ok: false, status: 429, text: async () => "rate limited" };
          }
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                answers: {
                  learn_d1: { type: "noul", noul: 0.46, confidence: 0.55 },
                  neg_d1: { type: "noul", noul: 0.1, confidence: 0.9 },
                },
              }),
          };
        },
      },
    );
    assert.deepEqual(dreamModels, ["gemini-decision-2", "gemini-decision-1"]);
    assert.equal(escRes.ok, true);
    assert.equal(escRes.telemetry.model, "gemini-decision-1");
    assert.equal(escRes.telemetry.fallbackFrom, "gemini-decision-2");
    assert.equal(escRes.telemetry.escalatedLowConfidence, 1);
    assert.equal(escRes.durableLearnings.length, 1);

    // v1.8.0: rejected_approach extraction + Rejected Approaches section in report (no false positives on validation prose)
    const rejTp = path.join(tmp, "rejected.jsonl");
    fs.writeFileSync(
      rejTp,
      `${[
        JSON.stringify({
          type: "USER_INPUT",
          step_index: 1,
          content:
            "<USER_REQUEST>We rejected the approach of a 341 MB local reranker because CPU latency was 7x slower.</USER_REQUEST>",
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          step_index: 2,
          content: "Отказались от патчинга ASAR, потому что ломается при каждом обновлении IDE.",
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          step_index: 3,
          content: "Relative apiKeyEnvFile paths are rejected by schema validation.",
        }),
      ].join("\n")}\n`,
      "utf8",
    );
    const rejDelta = extractSessionDelta([{ conversationId: "rej1", transcriptPath: rejTp }], {}, {});
    assert.equal(rejDelta.records.filter((r) => r.role === "rejected_approach").length, 2);
    const rejReport = renderMarkdownReport({
      ranAt: "2026-12-19T00:00:00Z",
      scannedFiles: [],
      findings: [],
      delta: {
        sessionsScanned: 1,
        sessionsWithNewSteps: 1,
        recordCount: 2,
        rejectedApproaches: [{ citation: "rej1:1", content: "Rejected 341 MB reranker due to latency." }],
      },
    });
    assert.match(rejReport, /## Rejected Approaches \(Do Not Retry\)/);

    // v1.8.0: verifyClaimGrounding & strictGrounding in applyChanges (unit boundaries + spacing normalization)
    const gBad = verifyClaimGrounding("Set timeout to 9999 ms on port 9999.", ["Timeout is 2200 ms on port 8765."]);
    assert.equal(gBad.ok, false);
    assert.ok(gBad.ungroundedClaims.includes("9999ms"));
    assert.ok(gBad.ungroundedClaims.includes("port 9999"));
    const gGood = verifyClaimGrounding("Keep timeout at 2200ms on port 8765 across 100 steps and 2 handlers.", [
      "Timeout is 2200 ms on port 8765.",
    ]);
    assert.equal(gGood.ok, true);

    const strictFail = applyChanges({
      wsRoot: ws,
      dataDir,
      policy,
      strictGrounding: true,
      changes: [
        {
          relPath: "docs/solutions/ungrounded-test.md",
          expectedSha256: null,
          content: "---\ntitle: Test\n---\nUse timeout 7777 ms on port 4321.\n",
        },
      ],
    });
    assert.equal(strictFail.ok, false);
    assert.equal(strictFail.code, "E_UNGROUNDED_CLAIMS");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
