import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  appendJsonlSafe,
  commitLock,
  DEFAULT_POLICY,
  isLockHeld,
  isSubagentPayload,
  isSubagentTranscript,
  isUnsafeWorkspaceRoot,
  isWslUncPath,
  loadPolicy,
  readJsonFileSafe,
  readJsonlSafe,
  readLastConsolidatedAt,
  readPluginVersion,
  redactSecrets,
  resolveWorkspaceDataDir,
  resolveWorkspaceRoot,
  rollbackLock,
  stripBom,
  tryAcquireLock,
  workspaceHash,
  writeFileAtomic,
} from "../scripts/dream-lib.mjs";

function makeTempDir(prefix = "agy-dream-lib-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("stripBom, readJsonFileSafe, and writeFileAtomic handle BOM and clean up temp files", () => {
  const tmp = makeTempDir();
  try {
    const p = path.join(tmp, "nested", "sample.json");
    writeFileAtomic(p, `\uFEFF{"ok":true}\n`);
    assert.equal(stripBom("\uFEFFabc"), "abc");
    assert.deepEqual(readJsonFileSafe(p), { ok: true });
    assert.deepEqual(fs.readdirSync(path.dirname(p)), ["sample.json"]);
    assert.equal(readJsonFileSafe(path.join(tmp, "missing.json")), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("appendJsonlSafe and readJsonlSafe tolerate blank and corrupted lines", () => {
  const tmp = makeTempDir();
  try {
    const p = path.join(tmp, "sessions.jsonl");
    appendJsonlSafe(p, { id: "c1", step: 1 });
    fs.appendFileSync(p, "{partial-corrupted-line\n\n", "utf8");
    appendJsonlSafe(p, { id: "c2", step: 5 });
    assert.deepEqual(readJsonlSafe(p), [
      { id: "c1", step: 1 },
      { id: "c2", step: 5 },
    ]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("isSubagentPayload, isSubagentTranscript, isWslUncPath, and resolveWorkspaceRoot guard boundaries", () => {
  const tmp = makeTempDir();
  try {
    assert.equal(isSubagentPayload({ isSubagent: true }), true);
    assert.equal(isSubagentPayload({ parentConversationId: "parent-1" }), true);
    assert.equal(isSubagentPayload({ conversationId: "main-1" }), false);

    const subTp = path.join(tmp, "sub.jsonl");
    fs.writeFileSync(
      subTp,
      `\uFEFF${JSON.stringify({ type: "SYSTEM_MESSAGE", source: "SYSTEM", content: "not actually sent by the user" })}\n`,
      "utf8",
    );
    const sdkSubTp = path.join(tmp, "sdk-sub.jsonl");
    fs.writeFileSync(
      sdkSubTp,
      `${JSON.stringify({ type: "SYSTEM_MESSAGE", source: "SYSTEM_SDK", content: "not actually sent by the user" })}\n`,
      "utf8",
    );
    const mainTp = path.join(tmp, "main.jsonl");
    fs.writeFileSync(mainTp, `${JSON.stringify({ type: "USER_INPUT", content: "hi" })}\n`, "utf8");
    assert.equal(isSubagentTranscript(subTp), true);
    assert.equal(isSubagentTranscript(sdkSubTp), true);
    assert.equal(isSubagentTranscript(mainTp), false);

    assert.equal(isWslUncPath("\\\\wsl$\\Ubuntu\\work"), true);
    assert.equal(isWslUncPath("//wsl.localhost/Ubuntu/work"), true);
    assert.equal(isWslUncPath("/work/repo"), false);

    assert.equal(resolveWorkspaceRoot({ workspacePaths: ["\\\\wsl$\\Ubuntu\\repo"] }), "");
    assert.equal(isUnsafeWorkspaceRoot(os.homedir()), true);
    assert.equal(isUnsafeWorkspaceRoot(os.tmpdir()), true);
    assert.equal(isUnsafeWorkspaceRoot(path.parse(os.tmpdir()).root), true);
    const demoWs = path.join(os.tmpdir(), "demo-ws");
    const otherWs = path.join(os.tmpdir(), "other");
    assert.equal(isUnsafeWorkspaceRoot(demoWs), false);
    assert.equal(resolveWorkspaceRoot({ workspacePaths: [os.homedir(), demoWs], cwd: otherWs }), path.resolve(demoWs));
    assert.equal(resolveWorkspaceRoot({ workspacePaths: [demoWs], cwd: otherWs }), path.resolve(demoWs));
    assert.equal(workspaceHash(demoWs).length, 12);
    assert.ok(DEFAULT_POLICY.targets.some((t) => t.path === "MEMORY.md" && t.mode === "mutable"));
    assert.equal(isLockHeld(path.join(tmp, "missing-lock")), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("loadPolicy preserves default audit-only targets and honors multi-path AGY_DREAM_MEMORY and AGY_DREAM_DATA_DIR", () => {
  const tmp = makeTempDir();
  try {
    fs.mkdirSync(path.join(tmp, ".agents"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, ".agents", "dream.json"),
      JSON.stringify({
        minHours: 12,
        minSessions: 3,
        targets: [{ path: "custom-notes", kind: "dir", mode: "mutable" }],
      }),
      "utf8",
    );
    const p1 = loadPolicy(tmp, {});
    assert.equal(p1.minHours, 12);
    assert.equal(p1.minSessions, 3);
    assert.equal(p1.maxIndexLines, DEFAULT_POLICY.maxIndexLines);
    assert.ok(p1.targets.some((t) => t.path === "AGENTS.md" && t.mode === "audit-only"));
    assert.ok(p1.targets.some((t) => t.path === "CODING_STANDARDS.md" && t.mode === "audit-only"));

    const p2 = loadPolicy(tmp, {
      AGY_DREAM_AUTO: "0",
      AGY_DREAM_MIN_HOURS: "48",
      AGY_DREAM_MIN_SESSIONS: "7",
      AGY_DREAM_MEMORY: `notes-a${path.delimiter}notes-b`,
    });
    assert.equal(p2.auto, false);
    assert.equal(p2.minHours, 48);
    assert.equal(p2.minSessions, 7);
    assert.ok(p2.targets.some((t) => t.path === "notes-a" && t.mode === "mutable"));
    assert.ok(p2.targets.some((t) => t.path === "notes-b" && t.mode === "mutable"));
    assert.ok(p2.targets.some((t) => t.path === "AGENTS.md" && t.mode === "audit-only"));

    const overrideDir = resolveWorkspaceDataDir(tmp, {
      AGY_DREAM_DATA_DIR: path.join(tmp, "override-data"),
      PLUGIN_DATA: path.join(tmp, "pdata"),
    });
    assert.equal(overrideDir, path.join(tmp, "override-data", workspaceHash(tmp)));

    // P1 split-brain fix: hook PLUGIN_DATA and agent shell ANTIGRAVITY_APP_DATA_DIR resolve identically
    const appData = path.join(tmp, "antigravity-cli");
    const expectedBase = path.join(path.resolve(appData), "plugin_data", "agy-dream");
    assert.equal(
      resolveWorkspaceDataDir(tmp, { PLUGIN_DATA: expectedBase }),
      path.join(expectedBase, workspaceHash(tmp)),
    );
    assert.equal(
      resolveWorkspaceDataDir(tmp, { ANTIGRAVITY_APP_DATA_DIR: appData }),
      path.join(expectedBase, workspaceHash(tmp)),
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("redactSecrets scrubs tokens (including lowercase sk_live_), assignments, complete and unclosed PEM keys, and high-entropy strings while keeping git SHAs", () => {
  const fakeGh = `${"ghp"}_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234`; // leak-check-ignore
  const fakeStripe = `${"sk"}_live_abcdefghijklmnopqrstuvwxyz1234`; // leak-check-ignore
  const fakeHighEnt = "aB9kL2mN5pQ8rS1tU4vW7xY0zC3dE6fG"; // leak-check-ignore
  const fakeUnclosedPem = `${"-----BEGIN"} RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA+fake/base64+body\nline2/no/end/footer`; // leak-check-ignore
  const gitSha = "e823c7fd8e1b95fea750e608a1749872cf0257e0";
  const raw = `Authorization: Bearer ${fakeHighEnt}\ntoken=${fakeGh}\nkey=${fakeStripe}\ncommit ${gitSha}\n${fakeHighEnt}\n${fakeUnclosedPem}`;
  const clean = redactSecrets(raw);
  assert.ok(!clean.includes(fakeGh));
  assert.ok(!clean.includes(fakeStripe));
  assert.ok(!clean.includes(fakeHighEnt));
  assert.ok(!clean.includes("MIIEpAIBAAKCAQEA"), "truncated/unclosed PEM body must be scrubbed");
  assert.ok(clean.includes("[REDACTED_PRIVATE_KEY]"));
  assert.ok(clean.includes(gitSha), "40-char git hex SHA must be preserved");
});

test("atomic wx PID lock separates .consolidate-lock from .last-consolidated across commit and rollback", () => {
  const tmp = makeTempDir();
  try {
    const lockPath = path.join(tmp, ".consolidate-lock");
    assert.equal(readLastConsolidatedAt(tmp), 0);

    const t0 = 1_700_000_000_000;
    const acq1 = tryAcquireLock(lockPath, { nowMs: t0, pid: 1001, isAlive: (p) => p === 1001 });
    assert.equal(acq1.acquired, true);
    assert.equal(readLastConsolidatedAt(tmp), 0, "acquiring lock must not update .last-consolidated");

    // Live holder contention
    const acq2 = tryAcquireLock(lockPath, {
      nowMs: t0 + 5_000,
      pid: 1002,
      staleMs: 3_600_000,
      isAlive: (p) => p === 1001,
    });
    assert.equal(acq2.acquired, false);
    assert.equal(acq2.reason, "held");

    // Dead PID reclaim
    const acq3 = tryAcquireLock(lockPath, {
      nowMs: t0 + 10_000,
      pid: 1003,
      staleMs: 3_600_000,
      isAlive: () => false,
    });
    assert.equal(acq3.acquired, true);

    // Commit updates .last-consolidated and unlinks .consolidate-lock
    const t1 = t0 + 20_000;
    commitLock(lockPath, { nowMs: t1 });
    assert.equal(fs.existsSync(lockPath), false);
    assert.ok(Math.abs(readLastConsolidatedAt(tmp) - t1) < 1500);

    // Acquire and rollback leaves .last-consolidated unchanged at t1
    const acq4 = tryAcquireLock(lockPath, { nowMs: t1 + 50_000, pid: 1004, isAlive: () => true });
    assert.equal(acq4.acquired, true);
    rollbackLock(lockPath);
    assert.equal(fs.existsSync(lockPath), false);
    assert.ok(Math.abs(readLastConsolidatedAt(tmp) - t1) < 1500);
    const manifestVer = JSON.parse(fs.readFileSync(new URL("../plugin.json", import.meta.url), "utf8")).version;
    assert.equal(readPluginVersion(import.meta.url), manifestVer);
    assert.equal(readPluginVersion("not-a-file-url"), "unknown");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
