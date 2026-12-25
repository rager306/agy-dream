import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { extractSessionDelta } from "../scripts/dream-extract.mjs";
import { commitLock, rollbackLock, tryAcquireLock, verifyLockOwnership } from "../scripts/dream-lib.mjs";
import { runDreamCycleAsync } from "../scripts/dream-ops.mjs";

test("v1.10.0 monotonic generation CAS fences stale workers from committing or deleting a newer lock", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dream-v110-cas-"));
  try {
    const lockPath = path.join(tmp, ".consolidate-lock");
    const first = tryAcquireLock(lockPath, { pid: 1001, nowMs: 1_000, staleMs: 60_000, isAlive: () => true });
    assert.equal(first.acquired, true);
    assert.equal(first.generation, 1);
    assert.equal(verifyLockOwnership(lockPath, first), true);

    // Worker 2 legitimately reclaims expired lock and bumps generation to 2
    const second = tryAcquireLock(lockPath, { pid: 2002, nowMs: 100_000, staleMs: 60_000, isAlive: () => true });
    assert.equal(second.acquired, true);
    assert.equal(second.generation, 2);
    assert.equal(verifyLockOwnership(lockPath, first), false);
    assert.equal(verifyLockOwnership(lockPath, second), true);

    // Stale worker 1 fails closed on commitLock & rollbackLock without clobbering worker 2's lock
    const staleCommit = commitLock(lockPath, { nowMs: 101_000, expectedLock: first });
    assert.deepEqual(staleCommit, { committed: false, reason: "fenced_out" });
    rollbackLock(lockPath, first);
    assert.equal(fs.existsSync(lockPath), true, "Stale rollback must not delete newer holder's lock");
    assert.equal(verifyLockOwnership(lockPath, second), true);

    // Worker 2 commits cleanly
    assert.deepEqual(commitLock(lockPath, { nowMs: 102_000, expectedLock: second }), { committed: true });
    assert.equal(fs.existsSync(lockPath), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v1.10.0 extractSessionDelta bounds oversized unread transcripts to trailing byte window cleanly", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dream-v110-bound-"));
  try {
    const tp = path.join(tmp, "transcript.jsonl");
    const lines = [];
    for (let i = 1; i <= 120; i += 1) {
      lines.push(
        JSON.stringify({
          type: "USER_INPUT",
          step_index: i,
          content: `<USER_REQUEST>step_${i}_payload_${"x".repeat(80)}</USER_REQUEST>`,
        }),
      );
    }
    fs.writeFileSync(tp, `${lines.join("\n")}\n`, "utf8");

    const res = extractSessionDelta(
      [{ conversationId: "conv-big", transcriptPath: tp, lastSeenAt: Date.now() }],
      {},
      { maxIncrementalReadBytes: 2048 },
    );
    assert.equal(res.sessionsScanned, 1);
    assert.ok(res.records.length > 0 && res.records.length < 40, "Must read bounded trailing window only");
    assert.match(res.records[res.records.length - 1].content, /step_120_payload_/);
    assert.equal(res.nextCursor["conv-big"].step, 120);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v1.10.0 runDreamCycleAsync aborts before overwriting artifacts when lock is reclaimed during async triage", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dream-v110-async-cas-"));
  try {
    const ws = path.join(tmp, "ws");
    const dataDir = path.join(tmp, "data");
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    const tp = path.join(tmp, "transcript.jsonl");
    fs.writeFileSync(
      tp,
      `${JSON.stringify({ type: "USER_INPUT", step_index: 1, content: "<USER_REQUEST>Never disable auth checks in production</USER_REQUEST>" })}\n`,
      "utf8",
    );
    fs.writeFileSync(
      path.join(dataDir, "sessions.jsonl"),
      `${JSON.stringify({ conversationId: "c1", transcriptPath: tp, lastSeenAt: 10_000 })}\n`,
      "utf8",
    );

    const lockPath = path.join(dataDir, ".consolidate-lock");
    const sentinel = JSON.stringify({ sentinel: "new-worker-digest" });
    const res = await runDreamCycleAsync({
      wsRoot: ws,
      dataDir,
      nowMs: 20_000,
      env: { GEMINI_API_KEY: "dummy-key", AGY_DREAM_DECISION_TRIAGE: "1" },
      lockOpts: { pid: 1001, staleMs: 5_000, isAlive: () => true },
      fetchFn: async () => {
        // Simulate another worker legitimately reclaiming expired lock & writing its digest mid-flight
        tryAcquireLock(lockPath, { pid: 2002, nowMs: 30_000, staleMs: 5_000, isAlive: () => true });
        fs.writeFileSync(path.join(dataDir, "dream-digest.json"), sentinel, "utf8");
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              answers: {
                learn_0: { type: "noul", noul: 0.9, confidence: 0.9 },
                neg_0: { type: "noul", noul: 0.9, confidence: 0.9 },
                tier_0: { type: "choice", choice: "negative_constraint", confidence: 0.9 },
                sal_0: { type: "score", score: 0.9 },
              },
            }),
        };
      },
    });
    assert.deepEqual(res, { status: "skipped_fenced", reason: "fenced_out" });
    assert.equal(fs.readFileSync(path.join(dataDir, "dream-digest.json"), "utf8"), sentinel);
    assert.equal(verifyLockOwnership(lockPath, { pid: 2002, generation: 2 }), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
