import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { checkSolutionContradictions, rerankSessionRecallCandidates } from "../scripts/dream-decision.mjs";
import { handleStop } from "../scripts/dream-hook.mjs";

test("checkSolutionContradictions and rerankSessionRecallCandidates surface fallback model and fallbackFrom after 429 cascade", async () => {
  let calls = 0;
  const cascadeFetch = async (url) => {
    calls += 1;
    if (calls === 1) {
      return new Response(JSON.stringify({ error: { message: "rate limited" } }), { status: 429 });
    }
    assert.equal(url.includes("decisions"), true);
    return new Response(
      JSON.stringify({
        answers: {
          contra_L1_N1: { noul: 0.91 },
          super_L1_N1: { noul: 0.2 },
          rel_c1: { noul: 0.88 },
        },
        usage: { input_token_count: 100 },
      }),
      { status: 200 },
    );
  };

  const contra = await checkSolutionContradictions(
    [{ citation: "t1", content: "Never use sync writeFileSync for lock rotation in scripts/lock.mjs" }],
    [
      {
        relPath: "docs/solutions/lock.md",
        title: "Lock rotation",
        summary: "Use sync writeFileSync in scripts/lock.mjs",
      },
    ],
    { apiKey: "mock-key", fetchFn: cascadeFetch },
  );
  assert.equal(contra.ok, true);
  assert.equal(contra.telemetry.model, "gemini-decision-1");
  assert.equal(contra.telemetry.fallbackFrom, "gemini-decision-2");

  calls = 0;
  const rerank = await rerankSessionRecallCandidates(
    [{ relPath: "docs/solutions/lock.md", title: "Lock rotation", tags: ["lock"], summary: "CAS fencing" }],
    ["scripts/lock.mjs"],
    { apiKey: "mock-key", fetchFn: cascadeFetch },
  );
  assert.equal(rerank.ok, true);
  assert.equal(rerank.model, "gemini-decision-1");
  assert.equal(rerank.fallbackFrom, "gemini-decision-2");
});

test("handleStop with auto=false skips sessions.jsonl compaction while .consolidate-lock is held", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-dream-lock-compact-"));
  const ws = path.join(tmp, "ws");
  const dataDir = path.join(tmp, "data");
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const sessionsPath = path.join(dataDir, "sessions.jsonl");
  const filler = JSON.stringify({ conversationId: "old", transcriptPath: "/nonexistent/old.jsonl", lastSeenAt: 1 });
  fs.writeFileSync(sessionsPath, `${filler}\n`.repeat(600), "utf8");
  const sizeBefore = fs.statSync(sessionsPath).size;
  assert.ok(sizeBefore > 32 * 1024);

  fs.writeFileSync(path.join(dataDir, ".consolidate-lock"), `${process.pid}:1\n`, "utf8");
  const res = handleStop(
    { cwd: ws, conversationId: "cur", transcriptPath: path.join(tmp, "cur.jsonl") },
    {
      dataDir,
      nowMs: Date.now(),
      isAlive: () => true,
      policy: { auto: false, maxSessionsRetained: 5, lockStaleMs: 600_000 },
    },
  );
  assert.equal(res.action, "recorded");
  assert.ok(fs.statSync(sessionsPath).size >= sizeBefore, "sessions.jsonl must not be compacted while lock is held");
});
