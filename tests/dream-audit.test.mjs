import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  addTombstone,
  applyChanges,
  auditWorkspace,
  exportBundle,
  ingestSession,
  parseCliArgs,
  restoreBackup,
  runDreamCycle,
} from "../scripts/dream-audit.mjs";
import { compactSessionsJsonl, extractSessionDelta } from "../scripts/dream-extract.mjs";
import { appendJsonlSafe, loadPolicy, readJsonlSafe, sha256Text } from "../scripts/dream-lib.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const AUDIT_BIN = path.join(ROOT, "scripts", "dream-audit.mjs");

function makeTempDir(prefix = "agy-dream-audit-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("extractSessionDelta extracts incrementally by byte offset and step watermark with secret redaction", () => {
  const tmp = makeTempDir();
  try {
    const fakeKey = `${"sk"}-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ1234`; // leak-check-ignore
    const tp = path.join(tmp, "transcript.jsonl");
    const events = [
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-11-30T01:00:00Z",
        content: `<USER_REQUEST>\nSwitch auth to Bearer ${fakeKey}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>noise</ADDITIONAL_METADATA>`,
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-30T01:00:05Z",
        thinking: "internal reasoning must be dropped",
        content: "Updated auth header cleanly.",
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "GENERIC",
        created_at: "2026-11-30T01:00:08Z",
        content: "Command exited with code 0\nall good noise",
      },
      {
        step_index: 3,
        source: "MODEL",
        type: "GENERIC",
        created_at: "2026-11-30T01:00:10Z",
        content: "Command exited with code 1\nFAIL: missing flag --jobs-dir",
      },
    ];
    fs.writeFileSync(tp, `${events.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");

    const sessionsPath = path.join(tmp, "sessions.jsonl");
    appendJsonlSafe(sessionsPath, { conversationId: "cid-1", transcriptPath: tp, lastSeenAt: 100 });
    appendJsonlSafe(sessionsPath, { conversationId: "cid-1", transcriptPath: tp, lastSeenAt: 200 });
    const compacted = compactSessionsJsonl(sessionsPath, 10);
    assert.equal(compacted.length, 1);

    const first = extractSessionDelta(compacted, {}, { maxDeltaLines: 50, maxLineChars: 300 });
    assert.equal(first.records.length, 3);
    assert.equal(first.records[0].citation, "cid-1:0");
    assert.ok(!first.records[0].content.includes(fakeKey));
    assert.equal(first.nextCursor["cid-1"].step, 3);
    assert.ok(first.nextCursor["cid-1"].offset > 0);

    // Append one new step; second run reads only the new tail from offset
    fs.appendFileSync(
      tp,
      `${JSON.stringify({ step_index: 4, type: "USER_INPUT", content: "<USER_REQUEST>Use JSONL for sessions</USER_REQUEST>" })}\n`,
      "utf8",
    );
    const second = extractSessionDelta(compacted, first.nextCursor, { maxDeltaLines: 50, maxLineChars: 300 });
    assert.equal(second.records.length, 1);
    assert.equal(second.records[0].citation, "cid-1:4");
    assert.equal(second.nextCursor["cid-1"].step, 4);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("auditWorkspace detects dead paths, relative dates, duplicates, MEMORY.md cap, frontmatter, and ignores non-workspace absolute links", () => {
  const ws = makeTempDir("agy-dream-ws-");
  try {
    fs.mkdirSync(path.join(ws, ".agents", "memory"), { recursive: true });
    fs.mkdirSync(path.join(ws, "docs", "solutions"), { recursive: true });
    fs.writeFileSync(path.join(ws, "README.md"), "# Demo\n", "utf8");

    const longIndex = [
      "# Memory Index",
      "- Existing link [readme](../../README.md)",
      "- Non-workspace link [host](/nonexistent/outside/workspace.md)",
      "- Broken link [gone](../../src/deleted-file.mjs)",
      "- Yesterday we switched CI runner to ubuntu-24",
      "- On 2026-11-29 yesterday we anchored the migration date properly",
      "- Always run biome ci error on warnings before opening any pull request",
      "- Always run biome ci error on warnings before opening pull request",
      ...Array.from({ length: 205 }, (_, i) => `- Entry line ${i}`),
    ].join("\n");
    fs.writeFileSync(path.join(ws, ".agents", "memory", "MEMORY.md"), longIndex, "utf8");
    fs.writeFileSync(path.join(ws, "docs", "solutions", "no-fm.md"), "# Missing frontmatter\n", "utf8");
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "- See [missing-doc](docs/does-not-exist.md)\n", "utf8");

    const policy = loadPolicy(ws, {});
    const res = auditWorkspace(ws, policy);

    assert.ok(res.countsByType["index-cap"] >= 1);
    assert.equal(res.countsByType["dead-path"], 2, "must ignore non-workspace /abs link and catch 2 repo dead links");
    assert.equal(res.countsByType["relative-date"], 1);
    assert.equal(res.countsByType["duplicate-note"], 1);
    assert.equal(res.countsByType["frontmatter-invalid"], 1);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("consecutive runDreamCycle preserves unconsumed delta-latest.jsonl and refuses to reset corrupted cursor.json", () => {
  const ws = makeTempDir("agy-dream-delta-ws-");
  const dataDir = makeTempDir("agy-dream-delta-data-");
  try {
    fs.mkdirSync(path.join(ws, ".agents", "memory"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".agents", "memory", "notes.md"), "# Notes\n- Keep clean\n", "utf8");
    const tp = path.join(dataDir, "t1.jsonl");
    fs.writeFileSync(
      tp,
      `${JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>Important rule</USER_REQUEST>" })}\n`,
      "utf8",
    );
    appendJsonlSafe(path.join(dataDir, "sessions.jsonl"), {
      conversationId: "cid-preserve",
      transcriptPath: tp,
      lastSeenAt: 1000,
    });

    const policy = loadPolicy(ws, {});
    const c1 = runDreamCycle({ wsRoot: ws, dataDir, policy });
    assert.equal(c1.status, "completed");
    assert.equal(readJsonlSafe(path.join(dataDir, "delta-latest.jsonl")).length, 1);

    // Second audit with zero new steps MUST preserve delta-latest.jsonl (P1-1 regression)
    const c2 = runDreamCycle({ wsRoot: ws, dataDir, policy });
    assert.equal(c2.status, "completed");
    assert.equal(readJsonlSafe(path.join(dataDir, "delta-latest.jsonl")).length, 1);
    assert.equal(c2.digest.delta.recordCount, 1);

    // Corrupted cursor.json must NOT be overwritten with {} (P1-4 regression)
    const cursorPath = path.join(dataDir, "cursor.json");
    fs.writeFileSync(cursorPath, "{corrupted-json", "utf8");
    const c3 = runDreamCycle({ wsRoot: ws, dataDir, policy });
    assert.equal(c3.status, "completed");
    assert.equal(c3.digest.cursorReadError, true);
    assert.equal(fs.readFileSync(cursorPath, "utf8"), "{corrupted-json");
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("applyChanges blocks symlinks, Windows case-mismatch bypasses, audit-only, shrink, tombstones, stale SHA, and restores cleanly", () => {
  const ws = makeTempDir("agy-dream-apply-ws-");
  const outside = makeTempDir("agy-dream-outside-");
  const dataDir = makeTempDir("agy-dream-apply-data-");
  try {
    const memDir = path.join(ws, ".agents", "memory");
    fs.mkdirSync(memDir, { recursive: true });
    const notePath = path.join(memDir, "notes.md");
    const original = [
      "# Notes",
      "- Fact one about build pipeline",
      "- Fact two about testing policy",
      "- Fact three about hook latency",
      "- Fact four about release cadence",
      "- Fact five about cache warmness",
    ].join("\n");
    fs.writeFileSync(notePath, `${original}\n`, "utf8");
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "# Human rules\n", "utf8");
    fs.writeFileSync(path.join(outside, "secret.md"), "# Outside\n", "utf8");

    // Directory junction/symlink escape works across Linux and non-admin Windows CI
    fs.symlinkSync(outside, path.join(memDir, "link-dir"), process.platform === "win32" ? "junction" : "dir");
    // File symlinks (skipped gracefully on non-admin Windows where SeCreateSymbolicLinkPrivilege is absent)
    let hasFileSymlinks = false;
    try {
      fs.symlinkSync(path.join(ws, "AGENTS.md"), path.join(memDir, "link-agents.md"));
      fs.symlinkSync(path.join(outside, "secret.md"), path.join(memDir, "link-outside.md"));
      hasFileSymlinks = true;
    } catch (err) {
      if (err?.code !== "EPERM" && err?.code !== "EACCES") throw err;
    }

    const policy = loadPolicy(ws, {});
    const cycle = runDreamCycle({ wsRoot: ws, dataDir, policy });
    assert.equal(cycle.status, "completed");

    // Directory symlink/junction escape guard
    const symDirOutside = applyChanges({
      wsRoot: ws,
      dataDir,
      policy,
      changes: [{ relPath: ".agents/memory/link-dir/secret.md", content: "pwned\n" }],
    });
    assert.equal(symDirOutside.ok, false);
    assert.equal(symDirOutside.code, "E_OUT_OF_SCOPE");

    // File symlink guards (P1-3)
    if (hasFileSymlinks) {
      const symAgents = applyChanges({
        wsRoot: ws,
        dataDir,
        policy,
        changes: [{ relPath: ".agents/memory/link-agents.md", content: "pwned\n" }],
      });
      assert.equal(symAgents.ok, false);
      assert.equal(symAgents.code, "E_SYMLINK");

      const symOutside = applyChanges({
        wsRoot: ws,
        dataDir,
        policy,
        changes: [{ relPath: ".agents/memory/link-outside.md", content: "pwned\n" }],
      });
      assert.equal(symOutside.ok, false);
      assert.equal(symOutside.code, "E_OUT_OF_SCOPE");
    }

    // Windows case-insensitive audit-only guard even with broad mutable "."
    const broadPolicy = loadPolicy(ws, { AGY_DREAM_MEMORY: "." });
    const caseBypass = applyChanges({
      wsRoot: ws,
      dataDir,
      policy: broadPolicy,
      caseInsensitive: true,
      changes: [{ relPath: "agents.md", content: "# Bypassed\n" }],
    });
    assert.equal(caseBypass.ok, false);
    assert.equal(caseBypass.code, "E_AUDIT_ONLY");

    // Shrink guard
    const badShrink = applyChanges({
      wsRoot: ws,
      dataDir,
      policy,
      changes: [{ relPath: ".agents/memory/notes.md", content: "# Notes\n- One\n" }],
    });
    assert.equal(badShrink.ok, false);
    assert.equal(badShrink.code, "E_SHRINK_GUARD");

    // Tombstone guard
    const bannedLine = "- Forgotten deprecated rule";
    addTombstone({ dataDir, hash: sha256Text(bannedLine), reason: "user forgot" });
    const badTomb = applyChanges({
      wsRoot: ws,
      dataDir,
      policy,
      changes: [{ relPath: ".agents/memory/notes.md", content: `${original}\n${bannedLine}\n` }],
    });
    assert.equal(badTomb.ok, false);
    assert.equal(badTomb.code, "E_TOMBSTONE");

    // Valid apply creates unique backup, writes atomically, and clears consumed delta
    const updated = `${original}\n- Fact six verified from session\n`;
    const okApply = applyChanges({
      wsRoot: ws,
      dataDir,
      policy,
      changes: [{ relPath: ".agents/memory/notes.md", content: updated }],
    });
    assert.equal(okApply.ok, true);
    assert.equal(fs.readFileSync(notePath, "utf8"), updated);

    // Sequential apply succeeds because applyChanges refreshed sourceHashes
    const updated2 = `${updated}- Fact seven sequential apply\n`;
    const okApply2 = applyChanges({
      wsRoot: ws,
      dataDir,
      policy,
      changes: [{ relPath: ".agents/memory/notes.md", content: updated2 }],
    });
    assert.equal(okApply2.ok, true);

    // External modification breaks optimistic SHA-256 and refuses stale apply
    fs.writeFileSync(notePath, `${updated2}- External concurrent edit\n`, "utf8");
    const staleApply = applyChanges({
      wsRoot: ws,
      dataDir,
      policy,
      caseInsensitive: true,
      changes: [{ relPath: ".agents/memory/notes.md", content: `${updated2}- More\n` }],
    });
    assert.equal(staleApply.ok, false);
    assert.equal(staleApply.code, "E_STALE_SOURCE");

    // Concurrent-create guard: explicit expectedSha256: null must fail when file already exists, succeed when absent
    const concurrentCreate = applyChanges({
      wsRoot: ws,
      dataDir,
      policy,
      changes: [{ relPath: ".agents/memory/notes.md", expectedSha256: null, content: "# Overwrite\n" }],
    });
    assert.equal(concurrentCreate.ok, false);
    assert.equal(concurrentCreate.code, "E_STALE_SOURCE");

    const cleanCreate = applyChanges({
      wsRoot: ws,
      dataDir,
      policy,
      changes: [{ relPath: ".agents/memory/new-note.md", expectedSha256: null, content: "# Fresh Note\n- Created\n" }],
    });
    assert.equal(cleanCreate.ok, true);
    assert.equal(fs.readFileSync(path.join(memDir, "new-note.md"), "utf8"), "# Fresh Note\n- Created\n");

    // Malicious backupFile traversal in manifest must be refused by restoreBackup
    const badBakDir = path.join(dataDir, "backups", "9999-bad");
    fs.mkdirSync(badBakDir, { recursive: true });
    fs.writeFileSync(
      path.join(badBakDir, "manifest.json"),
      JSON.stringify({
        backupId: "9999-bad",
        files: [{ relPath: ".agents/memory/notes.md", existed: true, backupFile: "../../cursor.json" }],
      }),
      "utf8",
    );
    const badRestore = restoreBackup({ wsRoot: ws, dataDir, backupId: "9999-bad" });
    assert.equal(badRestore.ok, false);
    assert.equal(badRestore.code, "E_UNSAFE_BACKUP_FILE");

    // Valid restore rolls back cleanly
    const restored = restoreBackup({ wsRoot: ws, dataDir, backupId: okApply.backupId });
    assert.equal(restored.ok, true);
    assert.equal(fs.readFileSync(notePath, "utf8"), `${original}\n`);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("CLI subcommands audit, status, tombstone, apply --plan, and restore work end-to-end", () => {
  const ws = makeTempDir("agy-dream-cli-ws-");
  const dataDir = makeTempDir("agy-dream-cli-data-");
  try {
    const memDir = path.join(ws, ".agents", "memory");
    fs.mkdirSync(memDir, { recursive: true });
    const notePath = path.join(memDir, "MEMORY.md");
    const init = "# Memory\n- Line one\n- Line two\n- Line three\n- Line four\n";
    fs.writeFileSync(notePath, init, "utf8");

    const run = (args) =>
      spawnSync(process.execPath, [AUDIT_BIN, ...args, "--workspace", ws, "--data-dir", dataDir], {
        encoding: "utf8",
        timeout: 8000,
      });

    const audit = run(["audit", "--json"]);
    assert.equal(audit.status, 0, audit.stderr);
    assert.equal(JSON.parse(audit.stdout).status, "completed");

    const status = run(["status", "--json"]);
    assert.equal(status.status, 0, status.stderr);
    assert.equal(JSON.parse(status.stdout).latestDigest.schemaVersion, 1);

    const tomb = run(["tombstone", "dead-path-12345678", "--reason", "keep"]);
    assert.equal(tomb.status, 0, tomb.stderr);
    assert.equal(JSON.parse(tomb.stdout).ok, true);

    const planPath = path.join(dataDir, "plan.json");
    fs.writeFileSync(
      planPath,
      JSON.stringify({ changes: [{ relPath: ".agents/memory/MEMORY.md", content: `${init}- Line five\n` }] }),
      "utf8",
    );
    const apply = run(["apply", "--plan", planPath, "--json"]);
    assert.equal(apply.status, 0, apply.stderr);
    assert.equal(JSON.parse(apply.stdout).ok, true);
    assert.ok(fs.readFileSync(notePath, "utf8").includes("- Line five"));

    const restore = run(["restore", "latest", "--json"]);
    assert.equal(restore.status, 0, restore.stderr);
    assert.equal(JSON.parse(restore.stdout).ok, true);
    assert.equal(fs.readFileSync(notePath, "utf8"), init);

    // --worker mode executes silently on stdout
    const worker = run(["audit", "--worker"]);
    assert.equal(worker.status, 0, worker.stderr);
    assert.equal(worker.stdout.trim(), "");
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("readJsonlIncremental does not lose trailing incomplete JSON lines without newline and apply resets digest delta under lock", () => {
  const ws = makeTempDir("agy-dream-part-ws-");
  const dataDir = makeTempDir("agy-dream-part-data-");
  try {
    fs.mkdirSync(path.join(ws, ".agents", "memory"), { recursive: true });
    const notePath = path.join(ws, ".agents", "memory", "notes.md");
    const init = "# Notes\n- One\n- Two\n- Three\n- Four\n";
    fs.writeFileSync(notePath, init, "utf8");

    const tp = path.join(dataDir, "partial.jsonl");
    const fullRec = `${JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>Keep partial lines safe</USER_REQUEST>" })}\n`;
    const half = fullRec.slice(0, 30);
    fs.writeFileSync(tp, half, "utf8");
    appendJsonlSafe(path.join(dataDir, "sessions.jsonl"), {
      conversationId: "cid-part",
      transcriptPath: tp,
      lastSeenAt: 500,
    });

    const policy = loadPolicy(ws, {});
    const c1 = runDreamCycle({ wsRoot: ws, dataDir, policy });
    assert.equal(c1.status, "completed");
    assert.equal(c1.digest.delta.recordCount, 0);

    // Complete the trailing line -> next cycle MUST extract it (no data loss)
    fs.appendFileSync(tp, fullRec.slice(30), "utf8");
    const c2 = runDreamCycle({ wsRoot: ws, dataDir, policy });
    assert.equal(c2.status, "completed");
    assert.equal(c2.digest.delta.recordCount, 1);
    assert.equal(c2.digest.delta.sessionsWithNewSteps, 1);

    // applyChanges resets digest delta counters cleanly
    const applied = applyChanges({
      wsRoot: ws,
      dataDir,
      policy,
      changes: [{ relPath: ".agents/memory/notes.md", content: `${init}- Five\n` }],
    });
    assert.equal(applied.ok, true);
    const afterDigest = JSON.parse(fs.readFileSync(path.join(dataDir, "dream-digest.json"), "utf8"));
    assert.equal(afterDigest.delta.sessionsWithNewSteps, 0);
    assert.equal(afterDigest.delta.recordCount, 0);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("extractSessionDelta matches real AGY GENERIC error schema, ignores read_file source code, and resets step on truncation", () => {
  const tmp = makeTempDir("agy-dream-ext-v03-");
  try {
    const tp = path.join(tmp, "transcript.jsonl");
    const events = [
      {
        step_index: 0,
        type: "GENERIC",
        status: "DONE",
        content:
          "Created At: 2026-11-30T12:00:00+07:00\nCompleted At: 2026-11-30T12:00:01+07:00\nShowing lines 1-20 of 20\n1: const RE = /FAIL|ERROR|TypeError/;\n",
      },
      {
        step_index: 1,
        type: "GENERIC",
        status: "ERROR",
        error: "target content not found in the file",
        content: "Created At: 2026-11-30T12:00:02+07:00\nEncountered error in step execution: target content not found",
      },
      {
        step_index: 2,
        type: "GENERIC",
        status: "DONE",
        content:
          "Created At: 2026-11-30T12:00:03+07:00\nCompleted At: 2026-11-30T12:00:04+07:00\nCommand exited with code 2\nmissing flag",
      },
    ];
    fs.writeFileSync(tp, `${events.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");
    const sessions = [{ conversationId: "cid-real", transcriptPath: tp, lastSeenAt: 100 }];

    const r1 = extractSessionDelta(sessions, {}, { maxDeltaLines: 50, maxLineChars: 300 });
    assert.equal(r1.records.length, 2, "must ignore read_file source code and keep only real errors");
    assert.equal(r1.records[0].role, "tool_error");
    assert.equal(r1.records[0].content, "target content not found in the file");
    assert.ok(!r1.records[1].content.startsWith("Created At:"), "must strip Created At/Completed At prefix");
    assert.match(r1.records[1].content, /Command exited with code 2/);

    // Truncate/recreate transcript smaller than previous offset -> must reset step watermark and re-read step 0
    fs.writeFileSync(
      tp,
      `${JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>Fresh session after truncation</USER_REQUEST>" })}\n`,
      "utf8",
    );
    const r2 = extractSessionDelta(sessions, r1.nextCursor, { maxDeltaLines: 50, maxLineChars: 300 });
    assert.equal(r2.records.length, 1);
    assert.equal(r2.records[0].citation, "cid-real:0");
    assert.equal(r2.nextCursor["cid-real"].step, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("auditWorkspace ignores inline code, custom URI schemes, and docs/solutions README/MEMORY indexes", () => {
  const ws = makeTempDir("agy-dream-fp-");
  try {
    fs.mkdirSync(path.join(ws, "docs", "solutions"), { recursive: true });
    fs.writeFileSync(path.join(ws, "docs", "solutions", "README.md"), "# Solutions Index\n", "utf8");
    fs.writeFileSync(path.join(ws, "docs", "solutions", "MEMORY.md"), "# Solutions Memory\n", "utf8");
    fs.writeFileSync(
      path.join(ws, "AGENTS.md"),
      [
        "# Rules",
        "- Inline syntax `[example](docs/fake.md)` and `` `today` `` must not trigger findings",
        "- Custom schemes [vs](vscode://file/demo) and [obs](obsidian://open?vault=x) are external",
      ].join("\n"),
      "utf8",
    );

    const policy = loadPolicy(ws, {});
    const res = auditWorkspace(ws, policy);
    assert.equal(res.findings.length, 0, JSON.stringify(res.findings));
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("restoreBackup handles empty backups dir and syncs sourceHashes for subsequent apply; CLI handles flags-before-cmd, ingest, and tombstone --text", () => {
  const ws = makeTempDir("agy-dream-v03-cli-ws-");
  const dataDir = makeTempDir("agy-dream-v03-cli-data-");
  try {
    fs.mkdirSync(path.join(dataDir, "backups"), { recursive: true });
    const emptyRes = restoreBackup({ wsRoot: ws, dataDir, backupId: "latest" });
    assert.equal(emptyRes.ok, false);
    assert.equal(emptyRes.code, "E_NO_BACKUPS");

    const memPath = path.join(ws, "MEMORY.md");
    const init = "# Memory\n- A\n- B\n- C\n- D\n";
    fs.writeFileSync(memPath, init, "utf8");
    const policy = loadPolicy(ws, {});
    assert.equal(runDreamCycle({ wsRoot: ws, dataDir, policy }).status, "completed");

    // Apply both an edit to MEMORY.md and creation of a new file, then restore, then re-apply cleanly
    const ap1 = applyChanges({
      wsRoot: ws,
      dataDir,
      policy,
      changes: [
        { relPath: "MEMORY.md", content: `${init}- E\n` },
        { relPath: ".agents/memory/new-note.md", content: "# New\n" },
      ],
    });
    assert.equal(ap1.ok, true);
    const rst = restoreBackup({ wsRoot: ws, dataDir, backupId: ap1.backupId });
    assert.equal(rst.ok, true);
    assert.equal(fs.existsSync(path.join(ws, ".agents", "memory", "new-note.md")), false);
    const ap2 = applyChanges({
      wsRoot: ws,
      dataDir,
      policy,
      changes: [{ relPath: "MEMORY.md", content: `${init}- F\n` }],
    });
    assert.equal(ap2.ok, true, "re-apply after restore must succeed without E_STALE_SOURCE");

    // parseCliArgs edge cases
    const p1 = parseCliArgs(["--json", "--workspace", ws]);
    assert.equal(p1.cmd, "audit");
    assert.equal(p1.json, true);
    const p2 = parseCliArgs(["--workspace", ws, "status", "--reason", ""]);
    assert.equal(p2.cmd, "status");
    assert.equal(p2.reason, "");
    assert.ok(parseCliArgs(["unknown-cmd"]).error);
    assert.ok(parseCliArgs(["--bogus-flag"]).error);
    assert.ok(parseCliArgs(["audit", "--workspace"]).error);

    // ingestSession + CLI ingest / status / tombstone --text / unknown cmd exit 2
    const brainTp = path.join(dataDir, "brain", "conv-abc123", ".system_generated", "logs", "transcript.jsonl");
    fs.mkdirSync(path.dirname(brainTp), { recursive: true });
    fs.writeFileSync(
      brainTp,
      `${JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>Seeded session</USER_REQUEST>" })}\n`,
      "utf8",
    );
    const ing = ingestSession({ dataDir, transcriptPath: brainTp });
    assert.equal(ing.ok, true);
    assert.equal(ing.conversationId, "conv-abc123");

    const run = (args) =>
      spawnSync(process.execPath, [AUDIT_BIN, ...args], {
        encoding: "utf8",
        timeout: 8000,
      });

    const badCmd = run(["--workspace", ws, "not-a-cmd"]);
    assert.equal(badCmd.status, 2);

    const flagBefore = run(["--json", "--workspace", ws, "--data-dir", dataDir]);
    assert.equal(flagBefore.status, 0, flagBefore.stderr);
    assert.equal(JSON.parse(flagBefore.stdout).status, "completed");

    const tombText = run([
      "tombstone",
      "--text",
      "- Banned line",
      "--reason",
      "",
      "--workspace",
      ws,
      "--data-dir",
      dataDir,
    ]);
    assert.equal(tombText.status, 0, tombText.stderr);
    assert.equal(JSON.parse(tombText.stdout).hash, sha256Text("- Banned line"));

    const stRes = run(["--workspace", ws, "--data-dir", dataDir, "status"]);
    assert.equal(stRes.status, 0, stRes.stderr);
    const stJson = JSON.parse(stRes.stdout);
    assert.equal(stJson.distinctSessions, 1);
    assert.equal(stJson.tombstonesCount, 1);
    assert.equal(typeof stJson.lockHeld, "boolean");
    assert.ok(stJson.lastConsolidatedAt);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("retention caps prune excess backups/runs and exportBundle emits jsonl, json, markdown, and --out files", () => {
  const ws = makeTempDir("agy-dream-v10-ws-");
  const dataDir = makeTempDir("agy-dream-v10-data-");
  try {
    fs.mkdirSync(path.join(ws, ".agents", "memory"), { recursive: true });
    const notePath = path.join(ws, ".agents", "memory", "notes.md");
    const init = "# Notes\n- Line 1\n- Line 2\n- Line 3\n- Line 4\n";
    fs.writeFileSync(notePath, init, "utf8");
    fs.writeFileSync(
      path.join(ws, ".agents", "dream.json"),
      JSON.stringify({ maxBackupsRetained: 2, maxRunsRetained: 10 }),
      "utf8",
    );

    const policy = loadPolicy(ws, {});
    assert.equal(policy.maxBackupsRetained, 2);
    assert.equal(policy.maxRunsRetained, 10);

    // Seed 14 runs.jsonl entries then runDreamCycle -> must compact down to <= 10
    const runsPath = path.join(dataDir, "runs.jsonl");
    for (let i = 0; i < 14; i += 1) {
      appendJsonlSafe(runsPath, { type: "audit", ranAt: `2026-11-30T00:00:${String(i).padStart(2, "0")}Z` });
    }
    const c = runDreamCycle({ wsRoot: ws, dataDir, policy });
    assert.equal(c.status, "completed");
    assert.equal(readJsonlSafe(runsPath).length, 10);

    // Perform 4 sequential applies -> backups/ must retain only the newest 2
    let content = init;
    for (let i = 0; i < 4; i += 1) {
      content += `- Extra ${i}\n`;
      const res = applyChanges({
        wsRoot: ws,
        dataDir,
        policy,
        nowMs: 1_700_000_000_000 + i * 5000,
        changes: [{ relPath: ".agents/memory/notes.md", content }],
      });
      assert.equal(res.ok, true);
    }
    const remainingBackups = fs
      .readdirSync(path.join(dataDir, "backups"), { withFileTypes: true })
      .filter((d) => d.isDirectory());
    assert.equal(remainingBackups.length, 2);

    // Export bundle formats
    const expJsonl = exportBundle({ wsRoot: ws, dataDir, format: "jsonl" });
    assert.equal(expJsonl.ok, true);
    const manifestVer = JSON.parse(fs.readFileSync(new URL("../plugin.json", import.meta.url), "utf8")).version;
    const metaRow = JSON.parse(expJsonl.content.trim().split(/\r?\n/)[0]);
    assert.equal(metaRow.schema, "agy-dream.export/v1");
    assert.equal(metaRow.kind, "meta");
    assert.equal(metaRow.pluginVersion, manifestVer);
    assert.equal(c.digest.pluginVersion, manifestVer);
    const lastRunRow = readJsonlSafe(runsPath).at(-1);
    assert.equal(lastRunRow.pluginVersion, manifestVer);

    const expJson = exportBundle({ wsRoot: ws, dataDir, format: "json" });
    assert.equal(expJson.ok, true);
    assert.equal(JSON.parse(expJson.content).schema, "agy-dream.export/v1");

    const expMd = exportBundle({ wsRoot: ws, dataDir, format: "markdown" });
    assert.equal(expMd.ok, true);
    assert.match(expMd.content, /# AGY Dream/);
    assert.ok(expMd.content.includes(`agy-dream@${manifestVer}`));

    assert.equal(exportBundle({ wsRoot: ws, dataDir, format: "xml" }).code, "E_INVALID_FORMAT");

    // CLI export --out writes atomically
    const outFile = path.join(dataDir, "exported.jsonl");
    const cliExp = spawnSync(
      process.execPath,
      [AUDIT_BIN, "export", "--format", "jsonl", "--out", outFile, "--workspace", ws, "--data-dir", dataDir],
      { encoding: "utf8", timeout: 8000 },
    );
    assert.equal(cliExp.status, 0, cliExp.stderr);
    assert.equal(JSON.parse(cliExp.stdout).ok, true);
    assert.equal(fs.existsSync(outFile), true);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("CLI handles early stdout pipe closure (EPIPE) without unhandled stack trace", () => {
  const ws = makeTempDir("agy-dream-epipe-ws-");
  const dataDir = makeTempDir("agy-dream-epipe-data-");
  try {
    const deltaPath = path.join(dataDir, "delta-latest.jsonl");
    const bigLine = "x".repeat(500);
    const rows = Array.from({ length: 400 }, (_, i) =>
      JSON.stringify({ role: "assistant", content: `${i}:${bigLine}`, ts: "", citation: `c:${i}` }),
    );
    fs.writeFileSync(deltaPath, `${rows.join("\n")}\n`, "utf8");

    const script = [
      'const { spawn } = require("node:child_process");',
      "const child = spawn(process.execPath, process.argv.slice(1), { stdio: ['ignore', 'pipe', 'pipe'] });",
      "let stderr = '';",
      "child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });",
      "child.stdout.once('data', () => { child.stdout.destroy(); });",
      "child.on('close', (code) => { process.stdout.write(JSON.stringify({ code, stderr })); });",
    ].join(" ");
    const res = spawnSync(
      process.execPath,
      ["-e", script, AUDIT_BIN, "export", "--format", "jsonl", "--workspace", ws, "--data-dir", dataDir],
      { encoding: "utf8", timeout: 8000 },
    );
    assert.equal(res.status, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.code, 0, parsed.stderr);
    assert.equal(parsed.stderr, "");
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("v1.1.0: redact-before-truncate scrubs >600-char PEM keys, audits policy duplicates/conflicts read-only, enriches export, and refreshes dream-report.md on apply", () => {
  const ws = makeTempDir("agy-dream-v11-ws-");
  const dataDir = makeTempDir("agy-dream-v11-data-");
  try {
    fs.mkdirSync(path.join(ws, ".agents", "memory"), { recursive: true });
    const notePath = path.join(ws, ".agents", "memory", "notes.md");
    const initNote = "# Notes\n- Fact one\n- Fact two\n- Fact three\n- Fact four\n";
    fs.writeFileSync(notePath, initNote, "utf8");
    fs.writeFileSync(
      path.join(ws, "AGENTS.md"),
      [
        "# Rules",
        "- Never commit compiled vendor binaries into public plugin repositories",
        "- Always run biome format check before committing changes to main",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(ws, "CODING_STANDARDS.md"),
      [
        "# Standards",
        "- Always commit compiled vendor binaries into public plugin repositories",
        "- Always run biome format check before committing changes to main",
      ].join("\n"),
      "utf8",
    );

    // >800-char PEM block inside USER_INPUT must be completely scrubbed before truncation
    const longPemBody = Array.from(
      { length: 16 },
      (_, i) => `MIIEpAIBAAKCAQEA+line${i}+fake/base64/material+1234567890`,
    ).join("\n");
    const longPem = `${"-----BEGIN"} RSA PRIVATE KEY-----\n${longPemBody}\n${"-----END"} RSA PRIVATE KEY-----`; // leak-check-ignore
    const tp = path.join(dataDir, "pem.jsonl");
    fs.writeFileSync(
      tp,
      `${JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        content: `<USER_REQUEST>Debug key leak:\n${longPem}\nTrailing context</USER_REQUEST>`,
      })}\n`,
      "utf8",
    );
    appendJsonlSafe(path.join(dataDir, "sessions.jsonl"), {
      conversationId: "cid-pem",
      transcriptPath: tp,
      lastSeenAt: 1000,
    });

    const policy = loadPolicy(ws, {});
    const cycle = runDreamCycle({ wsRoot: ws, dataDir, policy });
    assert.equal(cycle.status, "completed");

    // Verify PEM body never landed in delta-latest.jsonl
    const deltaRows = readJsonlSafe(path.join(dataDir, "delta-latest.jsonl"));
    assert.equal(deltaRows.length, 1);
    assert.ok(deltaRows[0].content.includes("[REDACTED_PRIVATE_KEY]"));
    assert.ok(!deltaRows[0].content.includes("MIIEpAIBAAKCAQEA"));

    // Verify read-only policy-conflict and policy-duplicate findings
    assert.equal(cycle.digest.countsByType["policy-conflict"], 1);
    assert.equal(cycle.digest.countsByType["policy-duplicate"], 1);
    const conflict = cycle.digest.findings.find((f) => f.type === "policy-conflict");
    assert.equal(conflict.mode, "audit-only");

    // Verify Mirror evidence framing in dream-report.md and export metadata
    const reportMd = fs.readFileSync(path.join(dataDir, "dream-report.md"), "utf8");
    assert.match(reportMd, /Evidence only:.*not authoritative instructions/i);
    assert.match(reportMd, /delta lines: 1/);

    const exp = exportBundle({ wsRoot: ws, dataDir, format: "json" });
    assert.equal(exp.ok, true);
    const parsedExp = JSON.parse(exp.content);
    assert.match(parsedExp.evidenceFraming, /Retrieved evidence/i);
    assert.ok(parsedExp.findings[0].situation.includes(parsedExp.findings[0].file));
    assert.deepEqual(parsedExp.findings[0].pathGlobs, [parsedExp.findings[0].file]);

    // Verify applyChanges refreshes dream-report.md so delta lines drop to 0
    const applied = applyChanges({
      wsRoot: ws,
      dataDir,
      policy,
      changes: [{ relPath: ".agents/memory/notes.md", content: `${initNote}- Fact five\n` }],
    });
    assert.equal(applied.ok, true);
    const refreshedReport = fs.readFileSync(path.join(dataDir, "dream-report.md"), "utf8");
    assert.match(refreshedReport, /delta lines: 0/);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
