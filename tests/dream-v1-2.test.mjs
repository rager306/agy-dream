import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseCliArgs, renderMarkdownReport, runCli, runDreamCycle } from "../scripts/dream-audit.mjs";
import { compactSessionsJsonl, extractSessionDelta } from "../scripts/dream-extract.mjs";
import {
  collectSessionRecall,
  collectSessionRecallAsync,
  globMatchesPath,
  handleSessionStart,
  handleStop,
  packRecallEntries,
  shouldInvokeRecallRerank,
} from "../scripts/dream-hook.mjs";
import {
  appendJsonlSafe,
  commitLock,
  isLikelyBinaryFile,
  loadPolicy,
  resolveCeDocsRoot,
  resolveCompactTranscriptPath,
  resolveSharedSessionId,
} from "../scripts/dream-lib.mjs";

test("globMatchesPath handles **, **/, *, and ? without corrupting regex semantics", () => {
  assert.equal(globMatchesPath("src/**/*.ts", "src/a/b/c.ts"), true);
  assert.equal(globMatchesPath("src/**/*.ts", "src/c.ts"), true);
  assert.equal(globMatchesPath("**/hooks.json", "hooks.json"), true);
  assert.equal(globMatchesPath("**/hooks.json", "a/b/hooks.json"), true);
  assert.equal(globMatchesPath("scripts/?.mjs", "scripts/a.mjs"), true);
  assert.equal(globMatchesPath("scripts/?.mjs", "scripts/ab.mjs"), false);
  assert.equal(globMatchesPath("src/*.ts", "src/a/b.ts"), false);
});

test("resolveSharedSessionId and isLikelyBinaryFile behave deterministically", () => {
  assert.equal(resolveSharedSessionId({ rootConversationId: "root-a", conversationId: "sub-a" }), "root-a");
  assert.equal(resolveSharedSessionId({ parentConversationId: "par-a", conversationId: "sub-a" }), "par-a");
  assert.equal(resolveSharedSessionId({ conversationId: "c-1" }), "c-1");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-dream-bin-"));
  try {
    const txtPath = path.join(tmp, "note.md");
    fs.writeFileSync(txtPath, "# Hello UTF-8\n", "utf8");
    assert.equal(isLikelyBinaryFile(txtPath), false);

    const pdfPath = path.join(tmp, "doc.pdf");
    fs.writeFileSync(pdfPath, Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]));
    assert.equal(isLikelyBinaryFile(pdfPath), true);

    const binPath = path.join(tmp, "blob.bin");
    fs.writeFileSync(binPath, Buffer.from([0x41, 0x00, 0x42, 0x43]));
    assert.equal(isLikelyBinaryFile(binPath), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("extractSessionDelta captures CHECKPOINT summaries and negative_constraint candidates with redaction", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-dream-ext-"));
  try {
    const ws = path.join(tmp, "ws");
    const dataDir = path.join(tmp, "data");
    fs.mkdirSync(ws, { recursive: true });
    const tpath = path.join(tmp, "t.jsonl");
    const fakeSecret = ["ghp", "_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6"].join("");
    const longBoilerplate =
      "# Resuming from a compaction\n\n" +
      "You are continuing work on the task described above. ".repeat(10) +
      "\n\n# Parent Agent Messages\nSummary boilerplate text.\n\n" +
      "## Key Decisions\nKept zero-MCP architecture and Node >= 20 compatibility.";
    const rows = [
      {
        type: "USER_INPUT",
        step_index: 1,
        content: `<USER_REQUEST>Never return empty {} from PreToolUse hooks and never leak ${fakeSecret}</USER_REQUEST>`,
      },
      {
        type: "CHECKPOINT",
        step_index: 2,
        content: longBoilerplate,
      },
    ];
    fs.writeFileSync(tpath, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");

    const delta = extractSessionDelta([{ conversationId: "c-v12", transcriptPath: tpath }], {}, {});
    assert.equal(
      delta.records.length,
      2,
      "Must emit 1 typed record per step without duplicating user + negative_constraint",
    );
    const roles = delta.records.map((r) => r.role);
    assert.deepEqual(roles, ["negative_constraint", "checkpoint"]);

    const ckptRec = delta.records.find((r) => r.role === "checkpoint");
    assert.match(ckptRec.content, /Kept zero-MCP architecture/, "Must strip compaction boilerplate before truncating");
    assert.equal(ckptRec.content.includes("Resuming from a compaction"), false);

    const negRec = delta.records.find((r) => r.role === "negative_constraint");
    assert.equal(negRec.content.includes(fakeSecret), false);
    assert.match(negRec.content, /\[REDACTED_KEY\]/);

    // Verify end-to-end dream cycle surfaces Candidate Negative Constraints in dream-report.md
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, "sessions.jsonl"),
      `${JSON.stringify({ conversationId: "c-v12", transcriptPath: tpath, lastSeenAt: Date.now() })}\n`,
    );
    const res = runDreamCycle({ wsRoot: ws, dataDir, skipLock: true });
    assert.equal(res.status, "completed");
    assert.equal(res.digest.delta.checkpointCount, 1);
    assert.equal(res.digest.delta.negativeConstraints.length, 1);
    assert.equal(res.digest.delta.negativeConstraints[0].seenCount, 1);
    assert.equal(res.digest.delta.negativeConstraints[0].confidence, 0.5);

    const report = renderMarkdownReport(res.digest);
    assert.match(report, /## Candidate Negative Constraints \(Invariant Bridge\)/);
    assert.match(report, /Never return empty \{\} from PreToolUse hooks/);

    // Recurring negative constraint across a second session increments seenCount & confidence and sorts first
    const tpath2 = path.join(tmp, "t2.jsonl");
    fs.writeFileSync(
      tpath2,
      `${JSON.stringify({
        type: "USER_INPUT",
        step_index: 3,
        content: `<USER_REQUEST>Never return empty {} from PreToolUse hooks and never leak ${fakeSecret}</USER_REQUEST>`,
      })}\n`,
      "utf8",
    );
    fs.appendFileSync(
      path.join(dataDir, "sessions.jsonl"),
      `${JSON.stringify({ conversationId: "c-v14", transcriptPath: tpath2, lastSeenAt: Date.now() + 1000 })}\n`,
    );
    const res2 = runDreamCycle({ wsRoot: ws, dataDir, skipLock: true });
    assert.equal(res2.status, "completed");
    assert.equal(res2.digest.delta.negativeConstraints.length, 1);
    assert.equal(res2.digest.delta.negativeConstraints[0].seenCount, 2);
    assert.equal(res2.digest.delta.negativeConstraints[0].confidence, 0.7);
    assert.match(renderMarkdownReport(res2.digest), /seen 2x, conf 0\.7/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("zero-MCP SessionStart recall matches dirty files to docs/solutions frontmatter within byte cap", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-dream-recall-"));
  try {
    const ws = path.join(tmp, "repo");
    const dataDir = path.join(tmp, "data");
    fs.mkdirSync(path.join(ws, "docs", "solutions", "hooks"), { recursive: true });
    fs.writeFileSync(
      path.join(ws, "docs", "solutions", "hooks", "pretooluse-deny.md"),
      [
        "---",
        'title: "PreToolUse empty object causes deny"',
        "module: hooks",
        "pathGlobs:",
        '  - "scripts/*hook*.mjs"',
        '  - "hooks.json"',
        "---",
        "# Lesson",
        "Always emit explicit decision.",
      ].join("\n"),
      "utf8",
    );

    const policy = loadPolicy(ws, {});
    const recall = collectSessionRecall(ws, policy, { dirtyPaths: ["scripts/guard-hook.mjs"], budgetMs: 5_000 });
    assert.match(recall, /Dream Recall agy-dream@/);
    assert.match(recall, /evidence only, verify against live files/);
    assert.match(recall, /PreToolUse empty object causes deny/);
    assert.ok(Buffer.byteLength(recall, "utf8") <= policy.recallMaxBytes);

    // Disabled via AGY_DREAM_RECALL=0
    const offPolicy = loadPolicy(ws, { AGY_DREAM_RECALL: "0" });
    assert.equal(collectSessionRecall(ws, offPolicy, { dirtyPaths: ["scripts/guard-hook.mjs"], budgetMs: 5_000 }), "");

    // Surface via handleSessionStart even with no unread digest
    const res = handleSessionStart({ workspacePaths: [ws] }, { dataDir, dirtyPaths: ["hooks.json"], budgetMs: 5_000 });
    assert.equal(res.action, "recalled");
    assert.equal(res.output.injectSteps.length, 1);
    assert.match(res.output.injectSteps[0].systemMessage.systemMessage, /PreToolUse empty object causes deny/);

    // ADR recall without frontmatter (heading + slug tokens) and stop-word/self-match filtering
    fs.mkdirSync(path.join(ws, "docs", "adr"), { recursive: true });
    fs.writeFileSync(
      path.join(ws, "docs", "adr", "0003-compaction-ledger.md"),
      "# ADR-0003: Post-Compaction Ledger Invariants\n\nKeep ledger under 1.2KB.\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(ws, "docs", "adr", "0004-use-json-for-scripts.md"),
      "# ADR-0004: Generic JSON Scripts\n",
      "utf8",
    );
    const adrRecall = collectSessionRecall(ws, policy, {
      dirtyPaths: ["scripts/compaction-worker.mjs"],
      budgetMs: 5_000,
    });
    assert.match(adrRecall, /docs\/adr\/0003-compaction-ledger\.md/);
    assert.match(adrRecall, /ADR-0003: Post-Compaction Ledger Invariants/);
    assert.equal(
      adrRecall.includes("0004-use-json-for-scripts"),
      false,
      "Generic stop-words/extensions must not match",
    );
    assert.equal(
      collectSessionRecall(ws, policy, { dirtyPaths: ["docs/adr/0003-compaction-ledger.md"], budgetMs: 5_000 }),
      "",
      "Editing an ADR file itself must not self-trigger recall",
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v1.5.0: composite Stop trigger (minStops & minCheckpoints), compact transcript preference, CE docs_root recall, and missing-transcript pruning", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-dream-v150-"));
  try {
    const ws = path.join(tmp, "repo");
    const dataDir = path.join(tmp, "data");
    fs.mkdirSync(path.join(ws, ".compound-engineering", "artifacts", "solutions"), { recursive: true });
    fs.writeFileSync(
      path.join(ws, ".compound-engineering", "config.yaml"),
      "docs_root: .compound-engineering/artifacts\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(ws, ".compound-engineering", "artifacts", "solutions", "ce-note.md"),
      [
        "---",
        'title: "CE artifacts solution note"',
        "module: worker",
        'pathGlobs: ["scripts/worker*.mjs"]',
        "---",
        "# Body",
      ].join("\n"),
      "utf8",
    );
    assert.equal(resolveCeDocsRoot(ws), ".compound-engineering/artifacts");

    // CE docs_root solutions recall works and skips self-edits
    const policy = loadPolicy(ws, { AGY_DREAM_MIN_STOPS: "4", AGY_DREAM_MIN_CHECKPOINTS: "2" });
    assert.equal(policy.minStops, 4);
    assert.equal(policy.minCheckpoints, 2);
    const ceRecall = collectSessionRecall(ws, policy, { dirtyPaths: ["scripts/worker-main.mjs"], budgetMs: 5_000 });
    assert.match(ceRecall, /CE artifacts solution note/);
    assert.equal(
      collectSessionRecall(ws, policy, {
        dirtyPaths: [".compound-engineering/artifacts/solutions/ce-note.md"],
        budgetMs: 5_000,
      }),
      "",
    );

    // Unsafe traversal docs_root must be rejected; quoted value with trailing comment must parse
    const badWs = path.join(tmp, "bad-repo");
    fs.mkdirSync(path.join(badWs, ".compound-engineering"), { recursive: true });
    fs.writeFileSync(path.join(badWs, ".compound-engineering", "config.yaml"), "docs_root: ../escape\n", "utf8");
    assert.equal(resolveCeDocsRoot(badWs), "");
    fs.writeFileSync(
      path.join(badWs, ".compound-engineering", "config.yaml"),
      'docs_root: ".compound-engineering/artifacts" # CE root\n',
      "utf8",
    );
    assert.equal(resolveCeDocsRoot(badWs), ".compound-engineering/artifacts");

    // Prefer sibling compact transcript.jsonl over transcript_full.jsonl
    const logsDir = path.join(tmp, "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    const fullTp = path.join(logsDir, "transcript_full.jsonl");
    const compactTp = path.join(logsDir, "transcript.jsonl");
    fs.writeFileSync(
      fullTp,
      `${JSON.stringify({ step_index: 1, type: "USER_INPUT", content: "<USER_REQUEST>from full</USER_REQUEST>" })}\n`,
      "utf8",
    );
    fs.writeFileSync(
      compactTp,
      `${[
        JSON.stringify({ step_index: 1, type: "USER_INPUT", content: "<USER_REQUEST>from compact</USER_REQUEST>" }),
        JSON.stringify({ step_index: 2, type: "CHECKPOINT", content: "## Summary\nFirst compaction" }),
        JSON.stringify({ step_index: 3, type: "CHECKPOINT", content: "## Summary\nSecond compaction" }),
      ].join("\n")}\n`,
      "utf8",
    );
    assert.equal(resolveCompactTranscriptPath(fullTp), compactTp);
    const delta = extractSessionDelta([{ conversationId: "cid-compact", transcriptPath: fullTp }], {}, policy);
    assert.equal(delta.records[0].content, "from compact");
    assert.equal(delta.nextCursor["cid-compact"].source, "transcript.jsonl");

    // Composite Stop trigger 1: single long session hits minCheckpoints=2 even within 24h time_gate after scanThrottleMs
    const t0 = 1_700_000_000_000;
    const dispatched = [];
    const spawnWorker = (w, d) => dispatched.push({ w, d });
    commitLock(path.join(dataDir, ".consolidate-lock"), { nowMs: t0 });
    const ckptRes = handleStop(
      { conversationId: "cid-single", transcriptPath: fullTp, workspacePaths: [ws] },
      { dataDir, policy, nowMs: t0 + 15 * 60 * 1000, spawnWorker },
    );
    assert.equal(ckptRes.action, "dispatched");
    assert.equal(ckptRes.trigger, "checkpoints");
    assert.equal(dispatched.length, 1);

    // Composite Stop trigger 2: single long session hits minStops=4 with zero checkpoints
    const dataDirStops = path.join(tmp, "data-stops");
    const noCkptTp = path.join(logsDir, "no-ckpt.jsonl");
    fs.writeFileSync(noCkptTp, `${JSON.stringify({ step_index: 1, type: "USER_INPUT", content: "hi" })}\n`, "utf8");
    const sessionsStops = path.join(dataDirStops, "sessions.jsonl");
    for (let i = 0; i < 3; i += 1) {
      appendJsonlSafe(sessionsStops, {
        conversationId: "cid-long",
        transcriptPath: noCkptTp,
        lastSeenAt: t0 + i * 1000,
      });
    }
    const stopRes = handleStop(
      { conversationId: "cid-long", transcriptPath: noCkptTp, workspacePaths: [ws] },
      { dataDir: dataDirStops, policy, nowMs: t0 + 20 * 60 * 1000, spawnWorker },
    );
    assert.equal(stopRes.action, "dispatched");
    assert.equal(stopRes.trigger, "stops");
    assert.equal(stopRes.newStops, 4);

    // compactSessionsJsonl with pruneMissing drops vanished worktree transcripts
    const prunePath = path.join(tmp, "prune-sessions.jsonl");
    appendJsonlSafe(prunePath, { conversationId: "live", transcriptPath: compactTp, lastSeenAt: 100 });
    appendJsonlSafe(prunePath, {
      conversationId: "dead-wt",
      transcriptPath: path.join(tmp, "vanished", "transcript.jsonl"),
      lastSeenAt: 200,
    });
    const pruned = compactSessionsJsonl(prunePath, 50, { pruneMissing: true });
    assert.equal(pruned.length, 1);
    assert.equal(pruned[0].conversationId, "live");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v1.9.0: budgeted SessionStart recall packing (+N more), when2call prefilter, and CLI --strict-grounding", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-dream-v190-"));
  try {
    // 1. packRecallEntries packs within UTF-8 byte budget and appends exact (+N more) footer
    const packed = packRecallEntries(["item-alpha-1", "item-beta-2", "item-gamma-3"], 60, "Recall: ", 2);
    assert.ok(Buffer.byteLength(packed, "utf8") <= 60);
    assert.match(packed, /item-alpha-1/);
    assert.match(packed, /\(\+[234] more\)$/);

    // 2. shouldInvokeRecallRerank deterministic fast-skip rules
    assert.equal(
      shouldInvokeRecallRerank({
        dirtyPaths: ["package-lock.json", "assets/logo.png"],
        allNotes: [{ relPath: "docs/solutions/a.md", title: "A" }],
        maxItems: 3,
      }).reason,
      "trivial_dirty_paths",
    );
    assert.equal(
      shouldInvokeRecallRerank({
        dirtyPaths: ["scripts/a.mjs"],
        matched: ["1", "2", "3"],
        matchedTotal: 3,
        exactGlobMatches: 3,
        allNotes: [1, 2, 3, 4],
        maxItems: 3,
      }).reason,
      "exact_glob_quota_met",
    );
    assert.equal(
      shouldInvokeRecallRerank({
        dirtyPaths: ["scripts/a.mjs"],
        matched: ["1", "2"],
        matchedTotal: 2,
        exactGlobMatches: 1,
        allNotes: [1, 2],
        maxItems: 3,
      }).reason,
      "all_notes_already_matched",
    );
    assert.equal(
      shouldInvokeRecallRerank({
        dirtyPaths: ["scripts/a.mjs"],
        matched: ["1", "2", "3"],
        matchedTotal: 12,
        exactGlobMatches: 0,
        allNotes: Array.from({ length: 12 }, (_, i) => i),
        maxItems: 3,
      }).invoke,
      true,
      "Tag/module saturation above maxItems must still allow semantic reranking",
    );

    // 3. End-to-end collectSessionRecall (+N more) and collectSessionRecallAsync prefilter skipping API call
    const ws = path.join(tmp, "repo");
    fs.mkdirSync(path.join(ws, "docs", "solutions"), { recursive: true });
    for (let i = 1; i <= 5; i += 1) {
      fs.writeFileSync(
        path.join(ws, "docs", "solutions", `note-${i}.md`),
        `---\ntitle: "Rule ${i} for hooks"\npathGlobs:\n  - "scripts/*.mjs"\n---\nBody ${i}\n`,
        "utf8",
      );
    }
    const isoEnv = {
      HOME: tmp,
      GEMINI_HOME: path.join(tmp, ".gemini"),
      PI_CODING_AGENT_DIR: path.join(tmp, ".omp", "agent"),
      AGY_DREAM_RECALL_RERANK: "on",
      GEMINI_API_KEY: "dummy-key",
    };
    const policy = loadPolicy(ws, isoEnv, { homeDir: tmp });
    const detRecall = collectSessionRecall(ws, policy, { dirtyPaths: ["scripts/app.mjs"], budgetMs: 5_000 });
    assert.match(detRecall, /\(\+\d+ more\)$/);
    assert.ok(Buffer.byteLength(detRecall, "utf8") <= policy.recallMaxBytes);

    let rerankFetchCalls = 0;
    const asyncRecall = await collectSessionRecallAsync(ws, policy, {
      dirtyPaths: ["scripts/app.mjs"],
      budgetMs: 5_000,
      env: isoEnv,
      fetchFn: async () => {
        rerankFetchCalls += 1;
        throw new Error("should be skipped by exact_glob_quota_met prefilter");
      },
    });
    assert.equal(rerankFetchCalls, 0);
    assert.match(asyncRecall, /\(\+\d+ more\)$/);

    // 4. parseCliArgs and runCli support --strict-grounding
    const parsed = parseCliArgs(["apply", "--workspace", ws, "--plan", "plan.json", "--strict-grounding"]);
    assert.equal(parsed.strictGrounding, true);

    const dataDir = path.join(tmp, "data");
    const planPath = path.join(tmp, "plan.json");
    fs.writeFileSync(
      planPath,
      JSON.stringify({
        changes: [
          {
            relPath: "docs/solutions/ungrounded-cli.md",
            expectedSha256: null,
            content: "---\ntitle: CLI Test\n---\nBind on port 54321 with timeout 8888 ms.\n",
          },
        ],
      }),
      "utf8",
    );
    const origWrite = process.stdout.write.bind(process.stdout);
    let captured = "";
    process.stdout.write = (chunk) => {
      captured += String(chunk);
      return true;
    };
    let exitCode;
    try {
      exitCode = await runCli([
        "apply",
        "--workspace",
        ws,
        "--data-dir",
        dataDir,
        "--plan",
        planPath,
        "--strict-grounding",
      ]);
    } finally {
      process.stdout.write = origWrite;
    }
    assert.equal(exitCode, 1);
    const outObj = JSON.parse(captured);
    assert.equal(outObj.ok, false);
    assert.equal(outObj.code, "E_UNGROUNDED_CLAIMS");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
